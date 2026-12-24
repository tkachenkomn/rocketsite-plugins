// PURPOSE: Reconcile a predeclared site review with actual evidence, independently of CMS publication.
// GREP_SUMMARY: RocketSite QA coverage matrix port preview breakpoints incomplete evidence
// STRUCTURE: scoped inventory -> deterministic checklist -> missing, blocked and failed cases
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { checkObservations, validateAssertions } from './assertions.mjs';
import { isMain } from './cli.mjs';
import { compareScreenshots } from './screenshots.mjs';

const validText = (value) => typeof value === 'string' && value.trim().length > 0;
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
function requireValue(ok, message) {
  if (!ok) throw Error(message);
}
function fields(value, names) {
  requireValue(
    record(value) && Object.keys(value).every((name) => names.includes(name)),
    'Проверьте тип и имена полей. Допустимы ' + names.join(', '),
  );
}
function widths(value) {
  requireValue(
    Array.isArray(value) && value.every((n) => Number.isSafeInteger(n) && n > 0),
    'Ширины должны быть целыми положительными числами.',
  );
  return value;
}

// Group CMS metadata before any per-page work. A template identifies the page's
// layout and behaviour, not a shared block or an individual record slug.
function selectRoutes(scope) {
  const templates = scope.templates === undefined ? [] : scope.templates;
  requireValue(
    Array.isArray(templates) &&
      templates.every((name) => validText(name) && name.trim() === name && name !== 'home') &&
      new Set(templates).size === templates.length,
    'Перечислите уникальные шаблоны в templates. Главная учитывается отдельно.',
  );
  const selected = new Map(['home', ...templates].map((name) => [name, null]));
  const paths = new Set();
  for (const route of scope.routes) {
    fields(route, [
      'path',
      'template',
      'representative',
      'states',
      'widths',
      'breakpoints',
      'discovered',
    ]);
    const { path, representative } = route;
    requireValue(
      validText(path) &&
        /^\/(?!\/)[^?#\\\s]*$/u.test(path) &&
        !decodeURIComponent(path)
          .split('/')
          .some((s) => s === '.' || s === '..'),
      'Укажите локальный путь без параметров, фрагментов и токенов.',
    );
    requireValue(!paths.has(path), 'Повтор адреса ' + path);
    paths.add(path);
    const name = route.template ?? 'home';
    requireValue(
      (path === '/' ? name === 'home' : name !== 'home') && selected.has(name),
      'Укажите шаблон из templates для ' + path + '. Главная должна иметь путь /.',
    );
    requireValue(
      representative === undefined || typeof representative === 'boolean',
      'Проверьте representative для ' + path,
    );
    const current = selected.get(name);
    requireValue(
      !representative || !current?.representative,
      'Для шаблона выбран второй пример ' + name,
    );
    if (!current || representative || (!current.representative && path < current.path))
      selected.set(name, route);
  }
  for (const [name, route] of selected)
    requireValue(
      route,
      name === 'home' ? 'Нет главной страницы /.' : 'Нет примера для шаблона ' + name,
    );
  return [...selected.values()];
}

const features = ['collections', 'forms', 'analytics', 'experiments'];
export function plan(scope) {
  fields(scope, [
    'tenant',
    'mode',
    'inputs',
    'features',
    'templates',
    'routes',
    'checks',
    'screenshots',
    'assertions',
  ]);
  requireValue(
    validText(scope.tenant) && ['port', 'change'].includes(scope.mode),
    'Нужны tenant и mode (port или change).',
  );
  requireValue(
    record(scope.inputs) &&
      ['reference', 'renderer', 'pages', 'designs'].every((key) =>
        Object.hasOwn(scope.inputs, key),
      ) &&
      Object.values(scope.inputs).every((item) => item === null || validText(item)),
    'Перечислите версии reference, renderer, pages и designs. Для неизвестных версий укажите null.',
  );
  fields(scope.features, features);
  requireValue(
    features.every(
      (name) =>
        scope.features[name] === true ||
        scope.features[name] === null ||
        validText(scope.features[name]),
    ),
    'Для каждого модуля укажите true, null либо обоснование неприменимости.',
  );
  requireValue(Array.isArray(scope.routes) && scope.routes.length > 0, 'Нет маршрутов.');
  const selected = selectRoutes(scope);
  const representatives = selected.map(({ path, template }) => ({
    path,
    template: template ?? 'home',
  }));
  const cases = new Map();
  const add = (...parts) => {
    const id = parts.map((part) => encodeURIComponent(part).replaceAll('%2F', '/')).join(':');
    requireValue(!cases.has(id), 'Повтор проверки ' + id);
    cases.set(id, { id, status: 'pending' });
  };
  for (const id of [
    'inventory',
    'site_check',
    'content',
    'journeys',
    'stress',
    'privacy',
    'performance',
    'exploration',
  ])
    add('site', id);
  for (const name of features) if (typeof scope.features[name] !== 'string') add('site', name);
  requireValue(
    scope.checks === undefined || Array.isArray(scope.checks),
    'checks должен быть списком.',
  );
  for (const name of scope.checks ?? []) {
    requireValue(validText(name), 'Укажите имя дополнительной проверки.');
    add('extra', name);
  }

  const port = scope.mode === 'port';
  const base = port ? [320, 390, 768, 1024, 1440] : [390, 768, 1440];
  if (typeof scope.features.forms !== 'string' && !port) base.unshift(320);
  for (const route of selected) {
    const { path, states } = route;
    requireValue(Array.isArray(states), 'Нужен список states для ' + path);
    for (const id of ['links-seo', 'runtime-media', 'keyboard-accessibility'])
      add('route', path, id);
    const sizes = new Set([...base, ...widths(route.widths ?? [])]);
    const discovered = route.discovered ?? [];
    requireValue(
      Array.isArray(discovered) && discovered.every(validText),
      'Некорректный список состояний DOM.',
    );
    const planned = new Set(
      states.map((state) => (typeof state === 'string' ? state : state?.name)),
    );
    const detected = new Set(discovered);
    requireValue(detected.size === discovered.length, 'Совпадают ID обнаруженных состояний.');
    const merged = [...states, ...discovered.filter((name) => !planned.has(name))];
    requireValue(
      typeof scope.features.forms !== 'string' ||
        !merged.some((state) => /^form-/u.test(typeof state === 'string' ? state : state?.name)),
      'Формы найдены, но модуль исключён.',
    );
    for (const state of ['initial', ...merged]) {
      const item = typeof state === 'string' ? { name: state } : state;
      fields(item, ['name', 'widths', 'reason']);
      requireValue(validText(item.name), 'Пустое состояние на ' + path);
      const views = item.widths === undefined ? sizes : new Set(widths(item.widths));
      requireValue(
        views.size > 0 &&
          (views === sizes || (validText(item.reason) && [...views].every((w) => sizes.has(w)))),
        'Для ограниченной видимости укажите причину и ширины из матрицы страницы.',
      );
      for (const width of views) {
        if (port) add('build', path, item.name, width);
        add('preview', path, item.name, width);
      }
    }
    const edges = new Set(widths(route.breakpoints ?? []).flatMap((n) => [n - 1, n, n + 1]));
    for (const width of edges)
      if (width > 0 && !sizes.has(width)) add('resize', path, 'initial', width);
  }
  requireValue(
    scope.screenshots === undefined || record(scope.screenshots),
    'Нужны эталоны по ID проверок.',
  );
  for (const [id, reference] of Object.entries(scope.screenshots ?? {})) {
    requireValue(cases.has(id) && /^(build|preview):/u.test(id), 'Нет визуальной проверки ' + id);
    fields(reference, ['file', 'sha256', 'areas', 'dpr']);
    requireValue(
      validText(reference.file) &&
        !isAbsolute(reference.file) &&
        validText(reference.sha256) &&
        /^[a-f0-9]{64}$/u.test(reference.sha256),
      'Нужны относительный путь и SHA-256 эталона ' + id,
    );
    requireValue(
      reference.dpr === undefined || (Number.isFinite(reference.dpr) && reference.dpr > 0),
      'Неверный DPR ' + id,
    );
    requireValue(
      reference.areas === undefined || (!port && Array.isArray(reference.areas)),
      'Области изменений допустимы только для правок.',
    );
    for (const area of reference.areas ?? []) {
      fields(area, ['x', 'y', 'width', 'height', 'reason']);
      requireValue(
        [area.x, area.y, area.width, area.height].every(Number.isSafeInteger) &&
          area.x >= 0 &&
          area.y >= 0 &&
          area.width > 0 &&
          area.height > 0 &&
          validText(area.reason),
        'Нужны координаты, размеры и причина изменения ' + id,
      );
    }
  }
  validateAssertions(scope.assertions, cases);
  const ids = [...cases.keys()];
  const planId = createHash('sha256')
    .update(JSON.stringify({ version: 2, scope: { ...scope, routes: selected }, ids }))
    .digest('hex');
  const unknownInputs = [
    ...Object.keys(scope.inputs).filter((key) => scope.inputs[key] === null),
    ...features.filter((name) => scope.features[name] === null).map((name) => 'features.' + name),
  ];
  return { planId, representatives, unknownInputs, checks: [...cases.values()] };
}

export function hasEvidence(root, file) {
  if (!validText(file) || isAbsolute(file)) return false;
  try {
    const target = realpathSync(resolve(root, file));
    const path = relative(root, target);
    if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return false;
    const stat = statSync(target);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function matchesPath(tenant, actual, expected) {
  if (typeof actual !== 'string' || !actual.startsWith('/')) return false;
  const clean = (path) => path.replace(/\/$/u, '') || '/';
  const prefix = '/preview/' + encodeURIComponent(tenant);
  return clean(actual) === clean(expected) || clean(actual) === clean(prefix + expected);
}

function layoutEvidence(root, scope, item, planId) {
  if (!hasEvidence(root, item.layout)) return;
  try {
    const bytes = readFileSync(resolve(root, item.layout));
    const result = JSON.parse(bytes);
    if (scope.inputs.reviewBinding || result.planId) {
      if (result.id !== item.id || result.planId !== planId) return;
      if (
        !item.id.startsWith('resize:') &&
        (!hasEvidence(root, item.actual) ||
          result.actualSha256 !==
            createHash('sha256')
              .update(readFileSync(resolve(root, item.actual)))
              .digest('hex'))
      )
        return;
    }
    const [, path, , width] = item.id.split(':').map(decodeURIComponent);
    if (
      !matchesPath(scope.tenant, result.path, path) ||
      result.viewport?.width !== Number(width) ||
      !Array.isArray(result.findings) ||
      !['failed', 'passed'].includes(result.status)
    )
      return;
    return {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      failed: result.status === 'failed' || result.findings.length > 0,
    };
  } catch {
    return;
  }
}

export function reconcile(scope, result, directory, diffDir) {
  const { planId, representatives, unknownInputs, checks } = plan(scope);
  requireValue(
    result?.planId === planId && Array.isArray(result.checks),
    'Другая матрица или ревизия. Обновите план.',
  );
  const missing = new Set(checks.map((item) => item.id));
  const failed = [],
    blocked = [];
  const root = realpathSync(directory);
  const comparisons = [];
  const layouts = {};
  if (diffDir) mkdirSync(diffDir, { mode: 0o700 });
  for (const item of result.checks) {
    requireValue(missing.delete(item?.id), 'Повтор или неизвестная проверка.');
    const { id, status, note, evidence } = item;
    requireValue(
      ['pending', 'blocked', 'failed', 'passed'].includes(status),
      'Неизвестный статус ' + id,
    );
    if (status === 'failed') failed.push({ id, note });
    if (status === 'pending' || status === 'blocked' || !validText(note)) {
      blocked.push({ id, reason: validText(note) ? note : 'Нет результата или объяснения' });
      continue;
    }
    if (!hasEvidence(root, evidence)) blocked.push({ id, reason: 'Нет локального подтверждения' });
    else if (scope.assertions?.[id] && status === 'passed') {
      const observations = checkObservations(
        resolve(root, evidence),
        planId,
        id,
        scope.assertions[id],
      );
      if (observations.missing.length)
        blocked.push({ id, reason: 'Нет измерений для ' + observations.missing.join(', ') });
      if (observations.failed.length)
        failed.push({ id, note: 'Расхождение по ' + observations.failed.join(', ') });
    }
    if (/^(?:build|preview|resize):/u.test(id) && (scope.inputs.reviewBinding || item.layout)) {
      const measured = layoutEvidence(root, scope, item, planId);
      if (!measured) blocked.push({ id, reason: 'Нет замера текущей страницы и ширины' });
      else {
        layouts[id] = measured.sha256;
        if (measured.failed && status !== 'failed')
          failed.push({ id, note: 'В замере вёрстки есть ошибки' });
      }
    }
    if (/^(?:build|preview):/u.test(id) && status === 'passed') {
      const reference = scope.screenshots?.[id];
      if (!reference || !hasEvidence(root, reference.file) || !hasEvidence(root, item.actual)) {
        blocked.push({ id, reason: 'Нет эталона или снимка проверяемой версии' });
        continue;
      }
      try {
        const comparison = compareScreenshots({
          id,
          mode: scope.mode,
          reference,
          before: resolve(root, reference.file),
          after: resolve(root, item.actual),
          diffDir,
        });
        comparisons.push(comparison);
        if (comparison.error) failed.push({ id, note: comparison.error });
      } catch (error) {
        blocked.push({ id, reason: error.message });
      }
    }
  }
  const gaps = [...missing].map((id) => ({ id, reason: 'Нет строки в отчёте' })).concat(blocked);
  const incomplete = gaps.length > 0 || unknownInputs.length > 0;
  const unresolved = new Set([...gaps, ...failed].map((item) => item.id));
  const groups = {};
  for (const { id } of checks) {
    const key = id.split(':')[0];
    groups[key] ??= { total: 0, passed: 0 };
    const group = groups[key];
    group.total++;
    if (!unresolved.has(id)) group.passed++;
  }
  return {
    planId,
    representatives,
    groups,
    comparisons,
    layouts,
    total: checks.length,
    passed: checks.length - unresolved.size,
    unknownInputs,
    gaps,
    failed,
    status: incomplete ? 'incomplete' : failed.length ? 'failed' : 'covered',
  };
}

if (isMain(import.meta.url)) {
  const [scopePath, resultsPath, diffDir, ...extra] = process.argv.slice(2);
  try {
    requireValue(
      scopePath && !extra.length,
      'Использование: node check-coverage.mjs scope.json [results.json [new-diff-dir]]',
    );
    const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
    const scope = read(scopePath);
    const result = resultsPath
      ? reconcile(scope, read(resultsPath), dirname(resultsPath), diffDir)
      : plan(scope);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = resultsPath ? { covered: 0, failed: 1, incomplete: 2 }[result.status] : 0;
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Некорректный JSON.' : error.message);
    process.exitCode = 2;
  }
}
