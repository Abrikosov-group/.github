import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildReviewPayload,
  buildBinaryCoverageSection,
  buildStaleReviewBody,
  collectDiffAnchors,
  collectDiffLines,
  main,
  partitionFindingAnchors,
  reviewNeeded,
  reviewMarker,
  trustedReviewBlockingFindings,
  trustedBinaryCoverage,
  validateBinaryManifest,
  validateFindingAnchors,
  validateReviewJson,
} from "./publish-claude-review.mjs";

import { digest, runContext, telemetry } from "./review-profile.mjs";

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const STANDARD = { role: "claude", ...telemetry("claude-test-A", []) };
const OTHER = { role: "claude", ...telemetry("claude-test-B", ["served-distinct"]) };
const CODEX = { role: "codex", ...telemetry("codex-test", ["codex-test"]) };

function pullRequestFixture({
  baseSha = BASE_SHA,
  headSha = HEAD_SHA,
  state = "open",
  draft = false,
} = {}) {
  return {
    state,
    draft,
    base: { sha: baseSha },
    head: { sha: headSha },
  };
}

function findingsMarker({ p0 = 0, p1 = 0, p2 = 0 } = {}) {
  return `<!-- review-findings:P0=${p0};P1=${p1};P2=${p2} -->`;
}

function binaryManifest(files = []) {
  const normalizedFiles = files.map((file, index) => {
    const blob = {
      oid: String(index + 3).repeat(40),
      bytes: 1024 + index,
      sha256: String(index + 3).repeat(64),
      format: index === 0 ? "font/woff2" : "application/pdf",
      source: index === 0
        ? { path: "assets/README.md", bytes: 120, sha256: "a".repeat(64) }
        : null,
      license: index === 0
        ? { path: "assets/OFL.txt", bytes: 240, sha256: "b".repeat(64) }
        : null,
    };
    return {
      status: file.oldPath === null ? "A" : file.newPath === null ? "D" : "M",
      oldPath: file.oldPath,
      newPath: file.newPath,
      oldPathEncoding: file.oldPath === null ? null : "utf8",
      newPathEncoding: file.newPath === null ? null : "utf8",
      oldPathBytesHex: null,
      newPathBytesHex: null,
      oldMode: file.oldPath === null ? null : "100644",
      newMode: file.newPath === null ? null : "100644",
      oldBlob: file.oldPath === null ? null : blob,
      newBlob: file.newPath === null ? null : blob,
      reason: "binary-content",
    };
  });
  return {
    schemaVersion: 2,
    baseSha: BASE_SHA,
    mergeBaseSha: BASE_SHA,
    headSha: HEAD_SHA,
    binaryManifestSha256: createHash("sha256").update(JSON.stringify(normalizedFiles)).digest("hex"),
    files: normalizedFiles,
  };
}

function binaryCoverageMarker(manifest = binaryManifest()) {
  return `<!-- review-binary-coverage:sha256=${manifest.binaryManifestSha256};files=${manifest.files.length} -->`;
}

function fileDiff({ oldPath = "src/example.ts", newPath = "src/example.ts", hunk }) {
  return [
    `diff --git a/${oldPath} b/${newPath}`,
    `--- ${oldPath === "/dev/null" ? oldPath : `a/${oldPath}`}`,
    `+++ ${newPath === "/dev/null" ? newPath : `b/${newPath}`}`,
    hunk,
  ].join("\n");
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function runMainWithFetch(fetchImplementation, environmentOverrides = {}) {
  const { profile = STANDARD, ...overrides } = environmentOverrides;
  const environment = {
    GITHUB_REPOSITORY: "example/sawabook",
    PR_NUMBER: "55",
    BASE_SHA,
    HEAD_SHA,
    GH_TOKEN: "test-token-without-production-access",
    REVIEW_DRAFTS: "false",
    REVIEW_ROLE: profile.role,
    GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1",
    REVIEW_JSON: JSON.stringify({ findings: [] }),
    BINARY_MANIFEST_JSON: JSON.stringify(binaryManifest()),
    ...overrides,
  };
  const directory = mkdtempSync(join(tmpdir(), "publish-proof-"));
  const report = environment.REVIEW_JSON_FILE ? readFileSync(environment.REVIEW_JSON_FILE) : environment.REVIEW_JSON;
  const proof = JSON.stringify({ ...profile, snapshot: runContext(environment), reportHash: digest(report),
    requested_effort: "xhigh", fast: false, automatic_fallback: false });
  environment.REVIEW_PROFILE_FILE = join(directory, "profile.json");
  environment.REVIEW_PROFILE_SHA256 = digest(proof);
  writeFileSync(environment.REVIEW_PROFILE_FILE, proof);
  const previousEnvironment = new Map(
    Object.keys(environment).map((key) => [key, process.env[key]]),
  );
  const previousFetch = globalThis.fetch;
  const previousLog = console.log;
  const previousWarn = console.warn;

  Object.assign(process.env, environment);
  globalThis.fetch = fetchImplementation;
  console.log = () => {};
  console.warn = () => {};

  try {
    await main();
  } finally {
    rmSync(directory, { recursive: true, force: true });
    globalThis.fetch = previousFetch;
    console.log = previousLog;
    console.warn = previousWarn;
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function withFetch(fetchImplementation, callback) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fetchImplementation;
  try {
    return await callback();
  } finally {
    globalThis.fetch = previousFetch;
  }
}

function validReview() {
  return {
    findings: [
      {
        priority: "P1",
        path: "src/example.ts",
        line: 12,
        side: "RIGHT",
        title: "Проверка пропускает ошибку",
        body: "При отрицательном значении запрос завершается с неверным результатом.",
      },
    ],
  };
}

test("валидирует строгий результат Claude", () => {
  assert.deepEqual(validateReviewJson(JSON.stringify(validReview())), validReview());
});

test("делает видимыми Unicode-символы из сбоя запуска 31894613583", () => {
  const review = validReview();
  review.findings[0].body =
    "Фильтр должен распознавать невидимые символы (\u200b-\u200f, \u2060, \ufeff) в имени файла.";

  const validated = validateReviewJson(review);

  assert.equal(
    validated.findings[0].body,
    "Фильтр должен распознавать невидимые символы (U+200B-U+200F, U+2060, U+FEFF) в имени файла.",
  );
  assert.doesNotMatch(validated.findings[0].body, /\p{Cf}/u);
});

test("Цитата префикса в замечании остаётся видимым текстом", () => {
  const review = validReview();
  review.findings[0].body = "Пример из кода `<!-- codex-review:` скрывает последнее замечание.";
  const checked = validateReviewJson(review);
  const payload = buildReviewPayload({findings: []}, BASE_SHA, HEAD_SHA, CODEX,
    {unanchoredFindings: checked.findings, binaryManifest: binaryManifest()});
  assert.equal(trustedReviewBlockingFindings(payload), 1);
  assert.match(payload.body, /codex-review:` скрывает/u);
  assert.equal(payload.body.split("<!-- codex-review:").length, 2);
  review.findings[0].body = "Проверка скрытого `<!-- произвольный текст -->` в отзыве.";
  assert.throws(() => validateReviewJson(review), /скрытую разметку/u);
});

test("после нормализации по-прежнему отклоняет скрытую разметку", () => {
  const review = validReview();
  review.findings[0].body = "Проверка пропускает <!-- служебный маркер --> внутри результата.";

  assert.throws(() => validateReviewJson(review), /скрытую разметку/u);
});

test("отклоняет неизвестные поля и обход пути", () => {
  assert.throws(
    () => validateReviewJson({ ...validReview(), summary: "лишнее" }),
    /неожиданные поля/u,
  );

  const review = validReview();
  review.findings[0].path = "../secret";
  assert.throws(() => validateReviewJson(review), /Недопустимый путь/u);
});

test("отклоняет неизвестную сторону до разбора привязок", () => {
  const review = validReview();
  review.findings[0].side = "CENTER";
  assert.throws(() => validateReviewJson(review), /side должен быть LEFT или RIGHT/u);
});

test("отклоняет дубли одной строки и похожие на секреты строки", () => {
  const duplicate = validReview();
  duplicate.findings.push({ ...duplicate.findings[0], priority: "P2" });
  assert.throws(() => validateReviewJson(duplicate), /только одно/u);

  const leakedSecret = validReview();
  leakedSecret.findings[0].body = `Утечка sk-ant-${"a".repeat(24)}`;
  assert.throws(() => validateReviewJson(leakedSecret), /похоже на секрет/u);

  const obfuscatedSecret = validReview();
  obfuscatedSecret.findings[0].body = `Утечка sk-ant-\u200b${"a".repeat(24)}`;
  assert.throws(() => validateReviewJson(obfuscatedSecret), /похоже на секрет/u);

  const telegramToken = validReview();
  telegramToken.findings[0].body = `Утечка 123456789:AA${"b".repeat(33)}`;
  assert.throws(() => validateReviewJson(telegramToken), /персональные данные/u);

  const personalEmail = validReview();
  personalEmail.findings[0].body = "В ошибку попадает адрес real.person@example.com пользователя.";
  assert.throws(() => validateReviewJson(personalEmail), /персональные данные/u);

  const telegramId = validReview();
  telegramId.findings[0].body = "В ошибку попадает Telegram ID 123456789 пользователя.";
  assert.throws(() => validateReviewJson(telegramId), /персональные данные/u);

  const paymentPayload = validReview();
  paymentPayload.findings[0].body = "В ошибку попадает payment_payload=private-order-12345.";
  assert.throws(() => validateReviewJson(paymentPayload), /персональные данные/u);
});

test("принимает обычные OAuth-идентификаторы", () => {
  const review = validReview();
  review.findings[0].path = "src/oauth_callback_handler.ts";
  review.findings[0].body = "Функция `oauth_callback_handler` пропускает обязательную проверку состояния.";

  assert.deepEqual(validateReviewJson(review), review);
});

test("отклоняет англоязычные заголовок и описание finding", () => {
  const englishTitle = validReview();
  englishTitle.findings[0].title = "Validation accepts an invalid value";
  assert.throws(() => validateReviewJson(englishTitle), /русский текст/u);

  const englishBody = validReview();
  englishBody.findings[0].body = "The request returns an invalid result for a negative value.";
  assert.throws(() => validateReviewJson(englishBody), /русский текст/u);

  const disguisedEnglish = validReview();
  disguisedEnglish.findings[0].body = "Ошибка: validation accepts an invalid request and returns the wrong result.";
  assert.throws(() => validateReviewJson(disguisedEnglish), /русский текст/u);
});

test("извлекает строки обеих сторон из zero-context diff", () => {
  const diff = [
    "@@ -4,2 +4,3 @@",
    "-old",
    "+new",
    "+newer",
    "+newest",
    "@@ -20,0 +25,2 @@",
    "+one",
    "+two",
    "@@ -40,2 +44,0 @@",
    "-deleted",
  ].join("\n");

  const lines = collectDiffLines(diff);
  assert.deepEqual([...lines.LEFT], [4, 5, 40, 41]);
  assert.deepEqual([...lines.RIGHT], [4, 5, 6, 25, 26]);
});

test("принимает finding только на изменённой стороне точного diff", () => {
  const review = validateReviewJson(validReview());
  validateFindingAnchors(
    review.findings,
    fileDiff({ hunk: "@@ -8,0 +12,1 @@\n+added" }),
  );

  review.findings[0].line = 13;
  assert.throws(
    () => validateFindingAnchors(
      review.findings,
      fileDiff({ hunk: "@@ -8,0 +12,1 @@\n+added" }),
    ),
    /не привязан/u,
  );

  review.findings[0].line = 8;
  review.findings[0].side = "LEFT";
  validateFindingAnchors(
    review.findings,
    fileDiff({ hunk: "@@ -8,1 +12,1 @@\n-old\n+added" }),
  );
});

test("неизвестный путь безопасно классифицируется как unanchored", () => {
  const finding = validReview().findings[0];
  finding.path = "src/missing.ts";

  const partition = partitionFindingAnchors(
    [finding],
    fileDiff({ hunk: "@@ -8,0 +12,1 @@\n+added" }),
  );

  assert.deepEqual(partition.anchored, []);
  assert.deepEqual(partition.unanchored, [finding]);
});

test("реконструированный безопасный patch публикует замечания только в итоге ревью", () => {
  const finding = validReview().findings[0];
  const reconstructedDiff = [
    "diff --git a/src/example.ts b/src/example.ts",
    "review-safe-reconstructed-patch true",
    "--- a/src/example.ts",
    "+++ b/src/example.ts",
    "@@ -1,12 +1,12 @@",
    "-old",
    "+new",
  ].join("\n");

  const partition = partitionFindingAnchors([finding], reconstructedDiff);

  assert.deepEqual(partition.anchored, []);
  assert.deepEqual(partition.unanchored, [finding]);
});

test("доверяет ровно одному корректному маркеру метрик", () => {
  assert.equal(trustedReviewBlockingFindings({ body: findingsMarker({ p1: 2, p2: 1 }) }), 3);
  assert.equal(trustedReviewBlockingFindings({ body: "legacy review" }), null);
  assert.equal(
    trustedReviewBlockingFindings({ body: `${findingsMarker()}\n${findingsMarker({ p1: 1 })}` }),
    null,
  );
  assert.equal(
    trustedReviewBlockingFindings({ body: findingsMarker({ p0: "9007199254740992" }) }),
    null,
  );
});

test("сохраняет LEFT и RIGHT anchors при rename", () => {
  const diff = fileDiff({
    oldPath: "src/old-name.ts",
    newPath: "src/new-name.ts",
    hunk: "@@ -10,2 +10,2 @@\n-old\n-deleted\n+new\n+added",
  });
  const anchors = collectDiffAnchors(diff);

  assert.deepEqual([...anchors.get("src/new-name.ts").LEFT], [10, 11]);
  assert.deepEqual([...anchors.get("src/new-name.ts").RIGHT], [10, 11]);
  assert.equal(anchors.has("src/old-name.ts"), false);

  const renamedFinding = validReview().findings[0];
  renamedFinding.path = "src/new-name.ts";
  renamedFinding.line = 10;
  renamedFinding.side = "LEFT";
  validateFindingAnchors([renamedFinding], diff);
});

test("создаёт одно review с итогом и inline comments", () => {
  const review = validateReviewJson(validReview());
  const payload = buildReviewPayload(review, BASE_SHA, HEAD_SHA, STANDARD);

  assert.equal(payload.event, "COMMENT");
  assert.equal(payload.commit_id, HEAD_SHA);
  assert.match(payload.body, /P0 — 0, P1 — 1, P2 — 0/u);
  assert.ok(payload.body.startsWith(reviewMarker(BASE_SHA, HEAD_SHA, STANDARD)));
  assert.match(payload.body, /claude-test-A.*Запрошенное усилие `xhigh`/u);
  assert.match(payload.body, /⚠️ Модель автора не подтверждена/u);
  assert.deepEqual(payload.comments, [
    {
      path: "src/example.ts",
      line: 12,
      side: "RIGHT",
      body: "[P1] Проверка пропускает ошибку\n\nПри отрицательном значении запрос завершается с неверным результатом.",
    },
  ]);
});

test("публикует точную границу бинарного анализа и доверяет только связанному marker", () => {
  const files = [
    { oldPath: null, newPath: "assets/font.woff2" },
    { oldPath: "docs/old.pdf", newPath: null },
  ];
  const manifest = validateBinaryManifest(binaryManifest(files), BASE_SHA, HEAD_SHA);
  const payload = buildReviewPayload(
    { findings: [] },
    BASE_SHA,
    HEAD_SHA,
    STANDARD,
    { binaryManifest: manifest },
  );

  assert.match(payload.body, /Исключённых бинарных файлов: \*\*2\*\*/u);
  assert.match(payload.body, /`assets\/font\.woff2`/u);
  assert.match(payload.body, /`docs\/old\.pdf`/u);
  assert.match(payload.body, /Их байты моделью не проверялись/u);
  assert.match(payload.body, /font\/woff2/u);
  assert.match(payload.body, /источник: `assets\/README\.md`/u);
  assert.match(payload.body, /лицензия: `assets\/OFL\.txt`/u);
  assert.equal(trustedBinaryCoverage({ body: payload.body }, manifest), true);
  assert.equal(
    trustedBinaryCoverage(
      { body: payload.body.replace(manifest.binaryManifestSha256, "0".repeat(64)) },
      manifest,
    ),
    false,
  );
  assert.deepEqual(
    buildBinaryCoverageSection(validateBinaryManifest(binaryManifest(), BASE_SHA, HEAD_SHA)).slice(-1),
    ["Исключённых бинарных файлов нет."],
  );
  assert.throws(
    () => validateBinaryManifest(binaryManifest([{ oldPath: null, newPath: "danger`marker.pdf" }]), BASE_SHA, HEAD_SHA),
    /допустимый path/u,
  );
  assert.throws(
    () => validateBinaryManifest(binaryManifest([{ oldPath: null, newPath: "danger\u200bmarker.pdf" }]), BASE_SHA, HEAD_SHA),
    /допустимый path/u,
  );
});

test("создаёт итог без inline comments при пустом результате", () => {
  const payload = buildReviewPayload({ findings: [] }, BASE_SHA, HEAD_SHA, STANDARD);
  assert.deepEqual(payload.comments, []);
  assert.match(payload.body, /Существенных проблем не найдено\./u);
});

test("Модель запроса отделена от подтверждения и роли, неизвестный профиль запрещён", () => {
  const marker = reviewMarker(BASE_SHA, HEAD_SHA, OTHER);
  assert.equal(marker, `<!-- claude-review:${BASE_SHA}:${HEAD_SHA}:claude-test-B -->\n<!-- claude-profile:xhigh-standard-v2 -->`);
  const payload = buildReviewPayload({ findings: [] }, BASE_SHA, HEAD_SHA, OTHER);
  assert.match(payload.body, /claude-test-B.*Подтверждённая модель.*served-distinct.*⚠️/u);
  assert.throws(() => reviewMarker(BASE_SHA, HEAD_SHA, { ...OTHER, role: "unknown" }), /роль/u);
  assert.throws(() => reviewMarker(BASE_SHA, HEAD_SHA, { ...OTHER, requested_model: "a b" }), /профиль/u);
  assert.throws(() => reviewMarker(BASE_SHA, HEAD_SHA, { ...OTHER, automatic_fallback: true }), /профиль/u);
});

test("У Codex собственный маркер даже при совпадении версий", () => {
  const profile = { ...CODEX, ...telemetry("claude-test-A", ["claude-test-A"]) };
  const payload = buildReviewPayload({ findings: [] }, BASE_SHA, HEAD_SHA, profile);
  assert.match(payload.body, /^<!-- codex-review:/u);
  assert.match(payload.body, /### Ревью Codex/u);
  assert.match(payload.body, /claude-test-A.*Запрошенное усилие `xhigh`/u);
  assert.doesNotMatch(payload.body, /⚠️|codex-fallback-profile/u);
  assert.notEqual(reviewMarker(BASE_SHA, HEAD_SHA, profile), reviewMarker(BASE_SHA, HEAD_SHA, STANDARD));
});

test("Только верный профиль, роль и снимок разрешают повторное использование", async () => {
  const reserve = { ...CODEX, automatic_fallback: true };
  for (const profile of [OTHER, CODEX, reserve]) {
    const { body } = buildReviewPayload({ findings: [] }, BASE_SHA, HEAD_SHA, profile);
    for (const [sha, text, fallbackEnabled, expected] of [
      [HEAD_SHA, body, true, false],
      [HEAD_SHA, body, false, profile === reserve],
      [BASE_SHA, body, true, true],
      [HEAD_SHA, body.replace("xhigh-standard-v2", "high-standard-v2"), true, true],
      [HEAD_SHA, body.replace(BASE_SHA, HEAD_SHA), true, true],
    ]) {
      const needed = await withFetch(async url => String(url).includes("/reviews?")
        ? jsonResponse([{ id: 100, commit_id: sha, user: { login: "github-actions[bot]" }, body: text }])
        : jsonResponse(pullRequestFixture()),
      () => reviewNeeded({ repository: "example/sawabook", pullNumber: 55, fallbackEnabled,
        baseSha: BASE_SHA, headSha: HEAD_SHA, role: profile.role, token: "test-token" }));
      assert.equal(needed, expected);
    }
  }
});

test("читает структурированный результат Codex из доверенного файла", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "organizational-review-json-"));
  const reviewPath = join(temporaryDirectory, "review.json");
  writeFileSync(reviewPath, JSON.stringify({ findings: [] }));
  const calls = [];
  const currentPullRequest = pullRequestFixture();

  try {
    await runMainWithFetch(async (url, options) => {
      calls.push({ url: String(url), options });
      if (calls.length === 1 || calls.length === 3 || calls.length === 5) {
        return jsonResponse(currentPullRequest);
      }
      if (calls.length === 2) {
        return jsonResponse([]);
      }
      return jsonResponse({
        id: 46,
        html_url: "https://github.com/example/sawabook/pull/55#spark-review",
      });
    }, {
      profile: CODEX,
      REVIEW_JSON: "",
      REVIEW_JSON_FILE: reviewPath,
    });
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }

  const payload = JSON.parse(calls[3].options.body);
  assert.match(payload.body, /codex-test/u);
});

test("до запуска Claude пропускает дубликат и устаревшее событие", async () => {
  const context = {
    repository: "example/sawabook",
    pullNumber: 55,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    role: STANDARD.role,
    token: "test-token-without-production-access",
  };
  const currentPullRequest = pullRequestFixture();
  const marker = reviewMarker(BASE_SHA, HEAD_SHA, STANDARD);

  const duplicateCalls = [];
  const duplicateNeeded = await withFetch(async (url) => {
    duplicateCalls.push(String(url));
    if (duplicateCalls.length === 1) {
      return jsonResponse(currentPullRequest);
    }
    return jsonResponse([{
      id: 10,
      commit_id: HEAD_SHA, user: { login: "github-actions[bot]" },
      body: `${marker}\n${findingsMarker()}`,
    }]);
  }, () => reviewNeeded(context));
  assert.equal(duplicateNeeded, false);
  assert.equal(duplicateCalls.length, 2);

  const missingCalls = [];
  const missingNeeded = await withFetch(async (url) => {
    missingCalls.push(String(url));
    return missingCalls.length === 1 ? jsonResponse(currentPullRequest) : jsonResponse([]);
  }, () => reviewNeeded(context));
  assert.equal(missingNeeded, true);
  assert.equal(missingCalls.length, 2);

  const staleCalls = [];
  const staleNeeded = await withFetch(async (url) => {
    staleCalls.push(String(url));
    return jsonResponse(pullRequestFixture({ headSha: "3".repeat(40) }));
  }, () => reviewNeeded(context));
  assert.equal(staleNeeded, false);
  assert.equal(staleCalls.length, 1);

  for (const unavailablePullRequest of [
    pullRequestFixture({ state: "closed" }),
    pullRequestFixture({ draft: true }),
  ]) {
    const unavailableCalls = [];
    const unavailableNeeded = await withFetch(async (url) => {
      unavailableCalls.push(String(url));
      return jsonResponse(unavailablePullRequest);
    }, () => reviewNeeded(context));
    assert.equal(unavailableNeeded, false);
    assert.equal(unavailableCalls.length, 1);
  }

  const appDuplicateCalls = [];
  const appDuplicateNeeded = await withFetch(async (url) => {
    appDuplicateCalls.push(String(url));
    if (appDuplicateCalls.length === 1) {
      return jsonResponse(currentPullRequest);
    }
    return jsonResponse([{
      commit_id: HEAD_SHA, user: { login: "abrikosov-review-gate-publisher[bot]" },
      id: 10,
      body: `${marker}\n${findingsMarker()}`,
    }]);
  }, () => reviewNeeded({
    ...context,
    publisherLogin: "abrikosov-review-gate-publisher[bot]",
  }));
  assert.equal(appDuplicateNeeded, false);

  const legacyNeeded = await withFetch(async (url) => {
    if (String(url).endsWith("/pulls/55")) {
      return jsonResponse(currentPullRequest);
    }
    return jsonResponse([{ id: 11, commit_id: HEAD_SHA, user: { login: "github-actions[bot]" }, body: marker }]);
  }, () => reviewNeeded(context));
  assert.equal(legacyNeeded, true);

  const latestLegacyNeeded = await withFetch(async (url) => {
    if (String(url).endsWith("/pulls/55")) {
      return jsonResponse(currentPullRequest);
    }
    return jsonResponse([
      {
        id: 12,
        commit_id: HEAD_SHA, user: { login: "github-actions[bot]" },
        body: `${marker}\n${findingsMarker()}`,
      },
      { id: 13, commit_id: HEAD_SHA, user: { login: "github-actions[bot]" }, body: marker },
    ]);
  }, () => reviewNeeded(context));
  assert.equal(latestLegacyNeeded, true);

  const forcedNeeded = await withFetch(
    async () => jsonResponse(currentPullRequest),
    () => reviewNeeded({ ...context, forceReview: true }),
  );
  assert.equal(forcedNeeded, true);
});

test("публикует итог и comments одним API-запросом после тройной проверки SHA", async () => {
  const calls = [];
  const currentPullRequest = pullRequestFixture();

  await runMainWithFetch(async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1 || calls.length === 3 || calls.length === 5) {
      return jsonResponse(currentPullRequest);
    }
    if (calls.length === 2) {
      return jsonResponse([]);
    }
    return jsonResponse({
      id: 42,
      html_url: "https://github.com/example/sawabook/pull/55#review",
    });
  });

  assert.equal(calls.length, 5);
  assert.equal(calls[3].options.method, "POST");
  assert.match(calls[3].url, /\/pulls\/55\/reviews$/u);
  const payload = JSON.parse(calls[3].options.body);
  assert.deepEqual(payload.comments, []);
  assert.ok(payload.body.startsWith(reviewMarker(BASE_SHA, HEAD_SHA, STANDARD)));
});

test("не публикует результат, если PR закрыт или возвращён в Draft", async () => {
  for (const unavailablePullRequest of [
    pullRequestFixture({ state: "closed" }),
    pullRequestFixture({ draft: true }),
  ]) {
    const calls = [];
    await runMainWithFetch(async (url, options) => {
      calls.push({ url: String(url), options });
      return jsonResponse(unavailablePullRequest);
    });
    assert.equal(calls.length, 1);
    assert.equal(calls.some((call) => call.options.method === "POST"), false);
  }
});

test("повторно проверяет open и Ready непосредственно перед публикацией", async () => {
  const calls = [];
  await runMainWithFetch(async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1) {
      return jsonResponse(pullRequestFixture());
    }
    if (calls.length === 2) {
      return jsonResponse([]);
    }
    return jsonResponse(pullRequestFixture({ state: "closed" }));
  });

  assert.equal(calls.length, 3);
  assert.equal(calls.some((call) => call.options.method === "POST"), false);
});

test("проверяет inline comments по точному diff из доверенного файла", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "organizational-review-diff-"));
  const diffPath = join(temporaryDirectory, "pull-request.diff");
  writeFileSync(
    diffPath,
    fileDiff({ hunk: "@@ -8,0 +12,1 @@\n+added" }),
  );
  const calls = [];
  const currentPullRequest = pullRequestFixture();

  try {
    await runMainWithFetch(async (url, options) => {
      calls.push({ url: String(url), options });
      if (calls.length === 1 || calls.length === 3 || calls.length === 5) {
        return jsonResponse(currentPullRequest);
      }
      if (calls.length === 2) {
        return jsonResponse([]);
      }
      return jsonResponse({
        id: 45,
        html_url: "https://github.com/example/sawabook/pull/55#review-with-comment",
      });
    }, {
      REVIEW_JSON: JSON.stringify(validReview()),
      DIFF_PATH: diffPath,
    });
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }

  const payload = JSON.parse(calls[3].options.body);
  assert.equal(payload.comments.length, 1);
  assert.equal(payload.comments[0].line, 12);
});

test("публикует замечание с неверной привязкой в итоге и сохраняет его в метриках", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "organizational-review-unanchored-"));
  const diffPath = join(temporaryDirectory, "pull-request.diff");
  const outputPath = join(temporaryDirectory, "github-output.txt");
  writeFileSync(diffPath, fileDiff({ hunk: "@@ -8,0 +12,1 @@\n+added" }));
  writeFileSync(outputPath, "");

  const review = validReview();
  review.findings.push({
    ...review.findings[0],
    priority: "P2",
    line: 13,
    title: "Замечание указано на неизменённой строке",
  });
  const partition = partitionFindingAnchors(review.findings, readFileSync(diffPath, "utf8"));
  assert.equal(partition.anchored.length, 1);
  assert.equal(partition.unanchored.length, 1);

  const calls = [];
  const currentPullRequest = pullRequestFixture();
  try {
    await runMainWithFetch(async (url, options) => {
      calls.push({ url: String(url), options });
      if (calls.length === 1 || calls.length === 3 || calls.length === 5) {
        return jsonResponse(currentPullRequest);
      }
      if (calls.length === 2) {
        return jsonResponse([]);
      }
      return jsonResponse({
        id: 47,
        html_url: "https://github.com/example/sawabook/pull/55#review-with-unanchored",
      });
    }, {
      REVIEW_JSON: JSON.stringify(review),
      DIFF_PATH: diffPath,
      GITHUB_OUTPUT: outputPath,
    });

    const payload = JSON.parse(calls[3].options.body);
    assert.equal(payload.comments.length, 1);
    assert.match(payload.body, /<!-- review-findings:P0=0;P1=1;P2=1 -->/u);
    assert.match(payload.body, /Замечания без корректной привязки/u);
    assert.match(readFileSync(outputPath, "utf8"), /^blocking_findings=2$/mu);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("не публикует повторное ревью того же diff", async () => {
  const calls = [];
  const marker = reviewMarker(BASE_SHA, HEAD_SHA, STANDARD);

  await runMainWithFetch(async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1) {
      return jsonResponse(pullRequestFixture());
    }
    return jsonResponse([
      {
        commit_id: HEAD_SHA, user: { login: "github-actions[bot]" },
        id: 20,
        body: `${marker}\n${findingsMarker({ p1: 1 })}\n${binaryCoverageMarker()}`,
        html_url: "https://github.com/example/sawabook/pull/55#existing-review",
      },
    ]);
  });

  assert.equal(calls.length, 2);
  assert.equal(calls.some((call) => call.options.method === "POST"), false);
});

test("переиздаёт legacy-ревью без доверенных метрик", async () => {
  const calls = [];
  const marker = reviewMarker(BASE_SHA, HEAD_SHA, STANDARD);
  const currentPullRequest = pullRequestFixture();

  await runMainWithFetch(async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1 || calls.length === 3 || calls.length === 5) {
      return jsonResponse(currentPullRequest);
    }
    if (calls.length === 2) {
      return jsonResponse([{
        id: 21,
        commit_id: HEAD_SHA, user: { login: "github-actions[bot]" },
        body: marker,
        html_url: "https://github.com/example/sawabook/pull/55#legacy-review",
      }]);
    }
    return jsonResponse({
      id: 22,
      html_url: "https://github.com/example/sawabook/pull/55#replacement-review",
    });
  });

  assert.equal(calls.length, 5);
  assert.equal(calls[3].options.method, "POST");
  assert.match(JSON.parse(calls[3].options.body).body, /<!-- review-findings:/u);
});

test("ручной запуск публикует новое ревью даже для уже проверенного SHA", async () => {
  const calls = [];
  const marker = reviewMarker(BASE_SHA, HEAD_SHA, STANDARD);
  const currentPullRequest = pullRequestFixture();

  await runMainWithFetch(async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1 || calls.length === 3 || calls.length === 5) {
      return jsonResponse(currentPullRequest);
    }
    if (calls.length === 2) {
      return jsonResponse([{
        commit_id: HEAD_SHA, user: { login: "abrikosov-review-gate-publisher[bot]" },
        body: marker,
      }]);
    }
    return jsonResponse({
      id: 99,
      html_url: "https://github.com/example/sawabook/pull/55#forced-review",
    });
  }, {
    FORCE_REVIEW: "true",
    REVIEW_PUBLISHER_LOGIN: "abrikosov-review-gate-publisher[bot]",
  });

  assert.equal(calls.length, 5);
  assert.equal(calls[3].options.method, "POST");
});

test("После смены настроек до доставки и возврата версии свежий P1 сохраняется без повторной публикации", async t => {
  const dir = mkdtempSync(join(tmpdir(), "review-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const diff = join(dir, "diff");
  writeFileSync(diff, fileDiff({ hunk: "@@ -1 +1 @@\n-old\n+new" }));
  const legacy = `<!-- claude-review:${BASE_SHA}:${HEAD_SHA}:claude-sonnet-5 -->\n${findingsMarker()}\n${binaryCoverageMarker()}`;
  const old = { id: 1, commit_id: HEAD_SHA, user: { login: "github-actions[bot]" }, body: legacy };
  const reviews = [old];
  let posts = 0;
  const fake = async (url, options) => {
    if (options.method === "POST") {
      posts++;
      reviews.unshift({ ...old, id: 2, body: JSON.parse(options.body).body });
      return jsonResponse({ id: 2, html_url: "https://example.org/review/2" });
    }
    return jsonResponse(url.includes("/reviews?") ? reviews : pullRequestFixture());
  };
  await runMainWithFetch(fake, { profile: OTHER, FORCE_REVIEW: "true", REVIEW_CLAUDE_MODEL: "changed-before-publish",
    REVIEW_JSON: JSON.stringify(validReview()), DIFF_PATH: diff, GITHUB_OUTPUT: output });
  assert.ok(reviews[0].body.startsWith(reviewMarker(BASE_SHA, HEAD_SHA, OTHER)));
  assert.match(reviews[0].body, /P1=1/u);
  reviews[0].body += "\nПример из проверяемого файла: <!-- codex-reviewer -->";
  reviews[0].body += "\nЦитаты `<!-- codex-review:`, `<!-- review-findings:` и `<!-- review-binary-coverage:`.";
  reviews.unshift({ ...old, id: 3, body: reviewMarker(BASE_SHA, HEAD_SHA, OTHER) + "\nУстарело" },
    { ...old, id: 4, body: legacy.replace(binaryCoverageMarker(), binaryCoverageMarker().replace(/[a-f0-9]{64}/u, "d".repeat(64))) });
  await runMainWithFetch(fake, { profile: STANDARD, FORCE_REVIEW: "false",
    REVIEW_CLAUDE_MODEL: STANDARD.requested_model, GITHUB_OUTPUT: output });
  assert.equal(posts, 1);
  assert.equal(readFileSync(output, "utf8"), "blocking_findings=1\nblocking_findings=1\n");
  assert.equal(old.body, legacy);
});

test("[6] помечает опубликованное ревью устаревшим при закрытии PR и падает закрыто", async () => {
  const calls = [];
  const currentPullRequest = pullRequestFixture();
  const changedPullRequest = pullRequestFixture({ state: "closed" });
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "review-stale-output-"));
  const outputPath = join(temporaryDirectory, "github-output.txt");
  writeFileSync(outputPath, "", "utf8");

  try {
    await assert.rejects(
      runMainWithFetch(async (url, options) => {
        calls.push({ url: String(url), options });
        if (calls.length === 1 || calls.length === 3) {
          return jsonResponse(currentPullRequest);
        }
        if (calls.length === 2) {
          return jsonResponse([]);
        }
        if (calls.length === 4) {
          return jsonResponse({
            id: 44,
            html_url: "https://github.com/example/sawabook/pull/55#stale-review",
          });
        }
        if (calls.length === 5) {
          return jsonResponse(changedPullRequest);
        }
        return jsonResponse({ id: 44, body: JSON.parse(options.body).body });
      }, { GITHUB_OUTPUT: outputPath }),
      /устаревшее ревью не считается успешно опубликованным/u,
    );

    assert.equal(calls.length, 6);
    assert.equal(calls[5].options.method, "PUT");
    assert.match(calls[5].url, /\/pulls\/55\/reviews\/44$/u);
    const stalePayload = JSON.parse(calls[5].options.body);
    assert.equal(
      stalePayload.body,
      buildStaleReviewBody(BASE_SHA, HEAD_SHA, STANDARD),
    );
    assert.match(stalePayload.body, /Ревью Claude устарело/u);
    assert.equal(readFileSync(outputPath, "utf8"), "");
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("[5] не публикует результат для устаревшего Head SHA", async () => {
  const calls = [];

  await runMainWithFetch(async (url, options) => {
    calls.push({ url: String(url), options });
    return jsonResponse(pullRequestFixture({ headSha: "3".repeat(40) }));
  });

  assert.equal(calls.length, 1);
  assert.equal(calls.some((call) => call.options.method === "POST"), false);
});


test("Draft opt-in публикует оба вида ревью и не повторяет доверенный отчёт", async () => {
  for (const model of [STANDARD, CODEX]) {
    const calls = [];
    await runMainWithFetch(async (url, options) => {
      calls.push({ url: String(url), options });
      if ([1, 3, 5].includes(calls.length)) return jsonResponse(pullRequestFixture({ draft: true }));
      if (calls.length === 2) return jsonResponse([]);
      return jsonResponse({ id: 42, html_url: "https://github.com/example/sawabook/pull/55#review" });
    }, { REVIEW_DRAFTS: "true", profile: model });
    assert.equal(calls.length, 5);
    assert.equal(calls[3].options.method, "POST");
    let reads = 0;
    const needed = await withFetch(async () => {
      reads++;
      if (reads === 1) return jsonResponse(pullRequestFixture({ draft: true }));
      return jsonResponse([{ commit_id: HEAD_SHA, user: { login: "github-actions[bot]" }, id: 42,
        body: `${reviewMarker(BASE_SHA, HEAD_SHA, model)}\n${findingsMarker()}\n${binaryCoverageMarker()}` }]);
    }, () => reviewNeeded({ repository: "example/sawabook", pullNumber: 55, baseSha: BASE_SHA,
      headSha: HEAD_SHA, role: model.role, token: "test", reviewDrafts: true, binaryManifest: binaryManifest() }));
    assert.equal(needed, false);
  }
});

test("Draft opt-in отклоняет закрытый PR, неверный тип draft и смену base/head", async () => {
  for (const fixture of [
    { draft: true, state: "closed" }, { draft: null }, { draft: "false" }, { draft: "true" },
    { draft: true, baseSha: "3".repeat(40) }, { draft: true, headSha: "3".repeat(40) },
  ]) {
    const calls = [];
    await runMainWithFetch(async (url, options) => {
      calls.push({ url, options }); return jsonResponse(pullRequestFixture(fixture));
    }, { REVIEW_DRAFTS: "true" });
    assert.equal(calls.length, 1);
    assert.equal(calls.some(c => c.options.method === "POST"), false);
  }
});

test("Draft opt-in компенсирует смену снимка после публикации", async () => {
  for (const changed of [{ state: "closed" }, { baseSha: "3".repeat(40) }, { headSha: "3".repeat(40) }]) {
    const calls = [];
    await assert.rejects(runMainWithFetch(async (url, options) => {
      calls.push({ url, options });
      if ([1, 3].includes(calls.length)) return jsonResponse(pullRequestFixture({ draft: true }));
      if (calls.length === 2) return jsonResponse([]);
      if (calls.length === 5) return jsonResponse(pullRequestFixture({ draft: true, ...changed }));
      return jsonResponse({ id: 42, html_url: "https://github.com/example/sawabook/pull/55#review" });
    }, { REVIEW_DRAFTS: "true" }), /устаревшее ревью/u);
    assert.equal(calls[5].options.method, "PUT");
    assert.match(JSON.parse(calls[5].options.body).body, /устарело/u);
  }
});
