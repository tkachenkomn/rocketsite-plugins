// PURPOSE: Compare detector outputs to independent labels and aggregate post-acceptance incidents.
// GREP_SUMMARY: calibration recall false positives instability costs missed regressions
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasEvidence } from './check-coverage.mjs';
import { isMain } from './cli.mjs';

export function summarize(cases, incidents = []) {
  const classes = new Map();
  const stat = (kind) => {
    if (typeof kind !== 'string' || !kind.trim()) throw Error('Пустой класс ошибки.');
    if (!classes.has(kind))
      classes.set(kind, { found: 0, missed: 0, falsePositive: 0, escaped: 0 });
    return classes.get(kind);
  };
  const result = {
    runs: 0,
    incomplete: 0,
    clean: 0,
    falseBlocks: 0,
    unstable: 0,
    single: 0,
    elapsedMs: 0,
    untimed: 0,
    incidents: incidents.length,
  };
  if (!cases.length) throw Error('Нет размеченных примеров.');
  const known = new Set();
  for (const { id, expected, runs } of cases) {
    if (!id || known.has(id) || !Array.isArray(expected) || !runs.length)
      throw Error('Проверьте примеры и наблюдения.');
    known.add(id);
    const signatures = new Set();
    const labels = new Set(expected);
    if (runs.length === 1) result.single++;
    for (const run of runs) {
      result.runs++;
      if (Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0) result.elapsedMs += run.elapsedMs;
      else result.untimed++;
      if (
        !['passed', 'failed'].includes(run.status) ||
        !Array.isArray(run.findings) ||
        (run.status === 'passed') !== (run.findings.length === 0)
      ) {
        result.incomplete++;
        signatures.add('incomplete');
        continue;
      }
      const observed = new Set(run.findings.map((item) => item.kind));
      signatures.add(JSON.stringify([...observed].sort()));
      if (!labels.size) {
        result.clean++;
        if (observed.size) result.falseBlocks++;
      }
      for (const kind of labels) stat(kind)[observed.has(kind) ? 'found' : 'missed']++;
      for (const kind of observed) if (!labels.has(kind)) stat(kind).falsePositive++;
    }
    if (signatures.size > 1) result.unstable++;
  }
  for (const kind of incidents) stat(kind).escaped++;
  for (const entry of classes.values()) {
    const n = entry.found + entry.missed;
    entry.recall = n ? entry.found / n : null;
  }
  return { ...result, classes: Object.fromEntries(classes) };
}

if (isMain(import.meta.url)) {
  try {
    const manifest = process.argv[2];
    const root = realpathSync(dirname(manifest));
    const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
    const { cases, incidents } = read(manifest);
    const score = summarize(
      cases.map((item) => ({
        ...item,
        runs: item.runs.map((file) => {
          if (!hasEvidence(root, file)) throw Error('Нет файла локального замера.');
          return read(join(root, file));
        }),
      })),
      incidents,
    );
    console.log(JSON.stringify(score, null, 2));
    process.exitCode =
      score.incomplete || score.untimed || score.single
        ? 2
        : score.unstable ||
            score.incidents ||
            Object.values(score.classes).some((item) => item.missed || item.falsePositive)
          ? 1
          : 0;
  } catch {
    console.error('Проверьте разметку и файлы замеров.');
    process.exitCode = 2;
  }
}
