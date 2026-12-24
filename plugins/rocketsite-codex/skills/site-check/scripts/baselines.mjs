// PURPOSE: Bind accepted after-images to the next site's review without recapturing the original.
// GREP_SUMMARY: RocketSite accepted screenshot reuse tenant revision capture profile
// STRUCTURE: explicit acceptance -> immutable local index -> matching verified references
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasEvidence, plan, reconcile } from './check-coverage.mjs';
import { isMain } from './cli.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
function indexFor(scope, revision) {
  const {
    tenant,
    inputs: { captureProfile },
  } = scope;
  if (!revision || !captureProfile) throw Error('Укажите версию сайта и inputs.captureProfile.');
  const key = { version: 1, tenant, revision, captureProfile };
  return { key, file: 'accepted-' + digest(JSON.stringify(key)) + '.json' };
}

// Never promote a normal comparison run. This is an explicit step after review of all changes.
export function acceptBaselines(scope, result, directory) {
  const report = reconcile(scope, result, directory);
  if (report.status !== 'covered')
    throw Error('Принять эталоны можно только после успешной проверки всех строк.');
  const { key, file } = indexFor(scope, scope.inputs.candidate);
  if (key.revision === scope.inputs.reference)
    throw Error('Нужна отдельная версия для принятого результата.');
  const paths = new Map(result.checks.map((row) => [row.id, row.actual]));
  const screenshots = {};
  for (const { id, actualSha256 } of report.comparisons) {
    if (!id.startsWith('preview:')) continue;
    const { dpr } = scope.screenshots[id];
    screenshots[id] = {
      file: paths.get(id),
      sha256: actualSha256,
      ...(dpr === undefined ? {} : { dpr }),
    };
  }
  const index = {
    ...key,
    planId: report.planId,
    representatives: report.representatives,
    screenshots,
  };
  writeFileSync(join(directory, file), JSON.stringify(index, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  return { file, count: Object.keys(screenshots).length };
}

export function reuseBaselines(scope, directory) {
  plan(scope);
  if (scope.mode !== 'change' || Object.keys(scope.screenshots ?? {}).length)
    throw Error('Начните с плана правки без прежних screenshots и областей изменений.');
  const root = realpathSync(directory);
  const { key, file } = indexFor(scope, scope.inputs.reference);
  const screenshots = {},
    missing = [];
  let index;
  if (hasEvidence(root, file)) {
    index = read(join(root, file));
    if (
      !Object.entries(key).every(([field, value]) => index?.[field] === value) ||
      !index.screenshots
    )
      throw Error('Индекс эталонов не соответствует сайту, версии или профилю.');
  }
  // Prefer the previously accepted example if it is still available. A deliberate
  // selection (e.g. the edited product) takes priority over a saved example.
  const accepted = new Map(index?.representatives?.map(({ path, template }) => [template, path]));
  const pinned = new Set(
    scope.routes.filter((row) => row.representative).map((row) => row.template),
  );
  const candidates = scope.routes.map((route) =>
    route.template && !pinned.has(route.template) && accepted.get(route.template) === route.path
      ? { ...route, representative: true }
      : route,
  );
  const { checks, representatives } = plan({ ...scope, routes: candidates });
  const paths = new Set(representatives.map(({ path }) => path));
  const matching = new Set(
    representatives
      .filter(({ path, template }) => accepted.get(template) === path)
      .map(({ path }) => path),
  );
  for (const { id } of checks) {
    if (!id.startsWith('preview:')) continue;
    const ref = index?.screenshots[id];
    if (
      !matching.has(decodeURIComponent(id.split(':')[1])) ||
      !ref ||
      !hasEvidence(root, ref.file) ||
      digest(readFileSync(join(root, ref.file))) !== ref.sha256
    ) {
      missing.push(id);
      continue;
    }
    const { file, sha256, dpr } = ref;
    screenshots[id] = { file, sha256, ...(dpr === undefined ? {} : { dpr }) };
  }
  const prepared = {
    ...scope,
    routes: candidates.filter((row) => paths.has(row.path)),
    screenshots,
  };
  plan(prepared);
  return { scope: prepared, missing };
}

if (isMain(import.meta.url)) {
  const [action, source, target, ...extra] = process.argv.slice(2);
  try {
    if (!['accept', 'reuse'].includes(action) || !source || !target || extra.length)
      throw Error(
        'Использование: node baselines.mjs accept scope.json results.json | reuse draft.json scope.json',
      );
    const scope = read(source);
    if (action === 'accept') {
      console.log(JSON.stringify(acceptBaselines(scope, read(target), dirname(target))));
    } else {
      const prepared = reuseBaselines(scope, dirname(target));
      writeFileSync(target, JSON.stringify(prepared.scope, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      console.log(
        JSON.stringify({
          reused: Object.keys(prepared.scope.screenshots).length,
          missing: prepared.missing,
        }),
      );
    }
  } catch (error) {
    console.error(
      error.code === 'EEXIST'
        ? 'Файл уже существует. Принятые эталоны и планы не перезаписываются.'
        : error.message,
    );
    process.exitCode = 2;
  }
}
