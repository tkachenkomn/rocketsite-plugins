// PURPOSE: Measure one open Ardia state across its planned viewports, without crawling or submitting.
// GREP_SUMMARY: visual acceptance automatic evidence discovery proof layout screenshots Ardia
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { matchesPath, plan } from './check-coverage.mjs';
import { checkLayout } from './check-layout.mjs';
import { isMain } from './cli.mjs';
import { capture } from './screenshots.mjs';
import { readInventory } from './site-inventory.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, value) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

function resize(session, width, height) {
  execFileSync(
    'ardia',
    ['browse', '--session', session, 'set', 'viewport', String(width), String(height)],
    { timeout: 30000, stdio: 'pipe' },
  );
}

// Run before binding baselines or collecting evidence. Never navigate, interact,
// or infer that an unseen state can be dropped from the review.
export function discover(scope, session, path, height, profilePath) {
  if (!session || session.startsWith('-') || !/^\d+$/u.test(height) || Number(height) < 100)
    throw Error('Проверьте сессию и высоту окна.');
  const widths = plan(scope).checks.flatMap(({ id }) => {
    const [kind, address, state, width] = id.split(':').map(decodeURIComponent);
    return kind === 'preview' && address === path && state === 'initial' ? [Number(width)] : [];
  });
  if (!widths.length) throw Error('Адрес не выбран для проверки.');
  const profile = profilePath ? read(profilePath) : {};
  const samples = widths.map((width) => {
    resize(session, width, height);
    const inventory = readInventory(session, profile.scope);
    if (!matchesPath(scope.tenant, inventory.path, path) || inventory.width !== width)
      throw Error('Открыт другой адрес или размер окна.');
    return inventory;
  });
  const next = structuredClone(scope);
  const route = next.routes.find((r) => r.path === path);
  route.breakpoints = [
    ...new Set([...(route.breakpoints ?? []), ...samples.flatMap((item) => item.breakpoints)]),
  ].sort((a, b) => a - b);
  const names = new Set(route.discovered);
  for (const item of samples) {
    if (new Set(item.states).size !== item.states.length)
      throw Error('Повтор идентификатора состояния.');
    for (const name of item.states) names.add(name);
  }
  route.discovered = [...names];
  const explicit = new Set(
    route.states.map((item) => (typeof item === 'string' ? item : item.name)),
  );
  for (const name of names) {
    // Only limit a known trigger present across the matrix. A missing trigger,
    // a closed tab or an unrecognised navigation contract still needs review.
    if (explicit.has(name) || !samples.every((item) => item.states.includes(name))) continue;
    const visible = samples.filter((item) => !item.hiddenTriggers.includes(name));
    if (visible.length && visible.length < samples.length) {
      route.states.push({
        name,
        widths: visible.map((item) => item.width),
        reason: 'В остальных размерах кнопка скрыта. Проверено в Ardia.',
      });
    }
  }
  plan(next);
  return {
    scope: next,
    unreadableSheets: Math.max(...samples.map((item) => item.unreadableSheets)),
  };
}

export function observe(scope, session, pattern, folder, height, profilePath, mode = 'full') {
  if (
    !session ||
    session.startsWith('-') ||
    !folder ||
    basename(folder) !== folder ||
    !/^\d+$/u.test(height) ||
    Number(height) < 100 ||
    !/^(preview|build|resize):/u.test(pattern) ||
    !['full', 'viewport'].includes(mode)
  )
    throw Error('Проверьте сессию, идентификатор проверки, каталог и высоту.');
  const review = plan(scope);
  const selection = review.checks.filter(
    ({ id }) => id === pattern || (pattern.endsWith(':*') && id.startsWith(pattern.slice(0, -1))),
  );
  if (!selection.length) throw Error('В плане нет такой проверки.');
  const profile = profilePath ? read(profilePath) : {};
  const [, field, state] = pattern.split(':').map(decodeURIComponent);
  if (state !== 'initial' && !profile.checks?.some((check) => !check.optionalContainer))
    throw Error('Для открытого состояния нужен обязательный селектор в профиле.');
  const route = scope.routes.find((r) => r.path === field);
  const states = new Set([
    ...(route.discovered ?? []),
    ...route.states.map((s) => (typeof s === 'string' ? s : s.name)),
  ]);
  mkdirSync(folder, { mode: 0o700 });
  const results = { planId: review.planId, checks: [] };
  for (const { id } of selection) {
    const width = id.split(':').at(-1);
    const started = Date.now();
    const row = { id, status: 'blocked', note: 'Не удалось измерить страницу в Ardia' };
    results.checks.push(row);
    try {
      resize(session, width, height);
      const layout = checkLayout(session, profilePath);
      if (
        !matchesPath(scope.tenant, layout.path, field) ||
        layout.viewport.width !== Number(width) ||
        layout.viewport.height !== Number(height)
      ) {
        row.note = 'Открыт другой адрес или размер окна';
        continue;
      }
      const inventory = readInventory(session, profile.scope);
      if (inventory.path !== layout.path || inventory.width !== Number(width)) continue;
      const added = state === 'initial' ? inventory.states.filter((s) => !states.has(s)) : [];
      const addedBreakpoints =
        state === 'initial'
          ? inventory.breakpoints.filter((edge) => !route.breakpoints?.includes(edge))
          : [];
      if (inventory.duplicateIds.length) layout.findings.push({ kind: 'duplicate_id' });
      if (inventory.missingTargets.length) layout.findings.push({ kind: 'missing_target' });
      if (added.length || addedBreakpoints.length) layout.status = 'incomplete';
      else if (layout.findings.length && layout.status === 'passed') layout.status = 'failed';
      const file = join(folder, width + '.json');
      const image = id.startsWith('resize:')
        ? null
        : capture(session, join(folder, width + '.png'), mode);
      const after = checkLayout(session, profilePath);
      if (
        after.path !== layout.path ||
        after.viewport.width !== layout.viewport.width ||
        after.viewport.height !== layout.viewport.height ||
        after.findings.some(
          (f) => !layout.findings.some((g) => JSON.stringify(g) === JSON.stringify(f)),
        )
      )
        layout.status = 'incomplete';
      save(file, {
        ...layout,
        planId: review.planId,
        id,
        inventory,
        added,
        addedBreakpoints,
        actualSha256: image?.sha256,
        elapsedMs: Date.now() - started,
      });
      row.status = layout.status === 'incomplete' ? 'blocked' : layout.status;
      row.note =
        added.length || addedBreakpoints.length
          ? 'Появились состояния или границы адаптивной вёрстки вне плана. Повторите discover.'
          : layout.status === 'incomplete'
            ? 'Неполный или нестабильный замер'
            : 'Замер Ardia и проверка DOM';
      row.evidence = file;
      row.layout = file;
      if (image) row.actual = image.file;
    } catch {
      row.note = 'Проверьте доступ, контейнер, профиль и готовность страницы в Ardia';
    }
  }
  save(join(folder, 'observations.json'), results);
  return results;
}

export function assemble(scope, fragments) {
  const result = plan(scope);
  const allowed = new Set(result.checks.map((row) => row.id));
  const rows = new Map();
  for (const part of fragments) {
    if (part.planId !== result.planId || !Array.isArray(part.checks))
      throw Error('Изменился план или версия.');
    for (const row of part.checks) {
      if (!allowed.has(row.id)) throw Error('Неизвестный ID в наблюдениях.');
      if (row.status === 'pending') continue;
      if (rows.has(row.id)) throw Error('Повтор результата ' + row.id);
      rows.set(row.id, row);
    }
  }
  return { planId: result.planId, checks: result.checks.map((row) => rows.get(row.id) ?? row) };
}

if (isMain(import.meta.url)) {
  try {
    const [action, scopePath, ...args] = process.argv.slice(2);
    if (action === 'discover' && (args.length === 4 || args.length === 5)) {
      const [session, path, out, height, profilePath] = args;
      const result = discover(read(scopePath), session, path, height, profilePath);
      save(out, result.scope);
      console.log(JSON.stringify({ path, unreadableSheets: result.unreadableSheets }));
    } else if (action === 'capture' && args.length >= 4 && args.length <= 6) {
      const result = observe(read(scopePath), ...args);
      console.log(JSON.stringify(result));
      process.exitCode = result.checks.some((r) => r.status === 'blocked')
        ? 2
        : result.checks.some((r) => r.status === 'failed')
          ? 1
          : 0;
    } else if (action === 'merge' && args.length >= 2) {
      const [out, ...parts] = args;
      save(out, assemble(read(scopePath), parts.map(read)));
    } else
      throw Error(
        'observe.mjs discover scope.json session path out.json height [profile.json] | capture scope.json session id folder height [profile.json [full|viewport]] | merge scope.json results.json part.json ...',
      );
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Некорректный JSON.' : error.message);
    process.exitCode = 2;
  }
}
