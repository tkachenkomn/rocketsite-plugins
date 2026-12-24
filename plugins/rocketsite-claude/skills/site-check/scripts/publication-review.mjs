// PURPOSE: Bind a template plan to a Studio candidate and export a redacted, independently checkable review.
// GREP_SUMMARY: candidate publication evidence sha256 approved snapshot redaction
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { hasEvidence, plan, reconcile } from './check-coverage.mjs';
import { isMain } from './cli.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export function bindReview(target, draft) {
  if (
    target?.version !== 'browser-review-v1' ||
    target.tenant !== draft.tenant ||
    ![
      target.binding,
      target.candidateDigest,
      target.artifactDigest,
      target.snapshotDigest,
      target.revisionsDigest,
    ].every(digest) ||
    !Array.isArray(target.templates) ||
    !target.templates.some((row) => row.path === '/') ||
    !target.renderer?.sourceRevision
  )
    throw Error('Нужен паспорт подготовленного выпуска этого сайта.');
  if (draft.inputs?.reviewBinding)
    throw Error('Для новой сборки начните с плана без привязки к прошлой сборке.');
  const inputs = {
    ...draft.inputs,
    candidate: target.candidateDigest,
    reviewBinding: target.binding,
    renderer: target.renderer.sourceRevision,
    artifact: target.artifactDigest,
    snapshot: target.snapshotDigest,
    revisions: target.revisionsDigest,
  };
  const scope = { ...draft, inputs };
  if (!scope.routes?.length) {
    scope.templates = target.templates.filter((row) => row.path !== '/').map((row) => row.template);
    scope.routes = target.templates.map(({ path, template }) => ({
      path,
      ...(path === '/' ? {} : { template }),
      states: [],
    }));
  }
  if (target.requiresPort && scope.mode !== 'port')
    throw Error('Для полной замены требуется проверка переноса.');
  if (target.personalForms && typeof scope.features.forms === 'string')
    throw Error('В выпуске есть формы. Включите проверку форм.');
  if (target.collectionData && typeof scope.features.collections === 'string')
    throw Error('В выпуске есть записи. Включите проверку коллекций.');
  if (plan(scope).representatives.length < target.templates.length)
    throw Error('В плане не хватает шаблонов из выпуска.');
  return scope;
}
export function exportReview(scope, results, dir) {
  const root = realpathSync(dir);
  const inputs = scope.inputs;
  if (!digest(inputs.reviewBinding) || !digest(inputs.candidate) || !inputs.captureProfile)
    throw Error('Сначала привяжите план к выпуску и укажите профиль съёмки.');
  const summary = reconcile(scope, results, root);
  const failed = new Set(summary.failed.map((row) => row.id)),
    gaps = new Set(summary.gaps.map((row) => row.id));
  const checks = new Map(results.checks.map((row) => [row.id, row]));
  const measured = new Map(summary.comparisons.map((row) => [row.id, row]));
  const rows = plan(scope).checks.map(({ id }) => {
    const [kind, field, state, w] = id.split(':').map(decodeURIComponent);
    const item = checks.get(id);
    const row = {
      id: hash(id),
      kind,
      verdict: failed.has(id) ? 'failed' : gaps.has(id) ? 'incomplete' : 'passed',
    };
    if (hasEvidence(root, item?.evidence))
      row.evidence = hash(readFileSync(resolve(root, item.evidence)));
    if (kind === 'site') row.name = field;
    if (kind === 'site' || kind === 'extra') return row;
    row.path = field.replace(/\/$/u, '') || '/';
    if (kind === 'route') {
      row.name = state;
      return row;
    }
    row.state = hash(state);
    row.width = Number(w);
    const layout = summary.layouts[id];
    if (layout) row.layout = layout;
    const comparison = measured.get(id);
    if (comparison?.actualSha256) {
      const { width, height, expected, unexpected, excluded, actualSha256 } = comparison;
      const reference = scope.screenshots[id];
      row.pixels = {
        before: reference.sha256,
        after: actualSha256,
        width,
        height,
        dpr: reference.dpr ?? 1,
        expected,
        unexpected,
        excluded,
        ...(excluded ? { areas: hash(JSON.stringify(reference.areas)) } : {}),
      };
    }
    return row;
  });
  return {
    version: 'browser-review-v1',
    binding: inputs.reviewBinding,
    planId: summary.planId,
    profile: hash(inputs.captureProfile),
    mode: scope.mode,
    capturedAt: new Date().toISOString(),
    unknown: summary.unknownInputs.length,
    omissions: Object.entries(scope.features)
      .filter(([, value]) => typeof value === 'string')
      .map(([feature, reason]) => ({ feature, reason: hash(reason) })),
    rows,
  };
}
if (isMain(import.meta.url)) {
  try {
    const [action, input, source, out, ...extra] = process.argv.slice(2);
    if (!out || extra.length || !['bind', 'export'].includes(action))
      throw Error(
        'Использование: publication-review.mjs bind target.json draft.json scope.json | export scope.json results.json report.json',
      );
    const value =
      action === 'bind'
        ? bindReview(read(input), read(source))
        : exportReview(read(input), read(source), dirname(source));
    writeFileSync(out, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    if (action === 'export') {
      const failed = value.rows.filter((row) => row.verdict === 'failed').length;
      const gaps = value.unknown + value.rows.filter((row) => row.verdict === 'incomplete').length;
      console.log(JSON.stringify({ total: value.rows.length, failed, gaps }));
      process.exitCode = gaps ? 2 : failed ? 1 : 0;
    }
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Некорректный JSON.' : error.message);
    process.exitCode = 2;
  }
}
