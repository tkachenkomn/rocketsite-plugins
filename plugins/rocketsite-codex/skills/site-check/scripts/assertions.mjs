// PURPOSE: Recompute deterministic business outcomes and performance budgets from local observations.
// GREP_SUMMARY: assertions expected outcomes form retries confirmations median budgets
import { readFileSync } from 'node:fs';

export function validateAssertions(assertions, checks) {
  if (assertions === undefined) return;
  if (!assertions || typeof assertions !== 'object' || Array.isArray(assertions))
    throw Error('Некорректные ожидания.');
  for (const [id, items] of Object.entries(assertions)) {
    if (
      !checks.has(id) ||
      !/^(site|route|extra):/u.test(id) ||
      !Array.isArray(items) ||
      !items.length
    )
      throw Error('Ожидания должны относиться к проверке в плане.');
    const names = new Set();
    for (const item of items) {
      if (
        !item ||
        typeof item.key !== 'string' ||
        !item.key.trim() ||
        names.has(item.key) ||
        Object.keys(item).length !== 2 ||
        !(
          ['boolean', 'string'].includes(typeof item.equals) ||
          Number.isFinite(item.equals) ||
          (Number.isFinite(item.medianMax) && item.medianMax >= 0)
        )
      )
        throw Error('Задайте уникальный key и equals либо medianMax.');
      names.add(item.key);
    }
  }
}

export function evaluate(items, values) {
  const failed = [],
    missing = [];
  for (const item of items) {
    const { key } = item;
    const actual = values && Object.hasOwn(values, key) ? values[key] : undefined;
    if (Object.hasOwn(item, 'equals')) {
      if (actual === undefined || actual === null) missing.push(key);
      else if (actual !== item.equals) failed.push(key);
      continue;
    }
    if (
      !Array.isArray(actual) ||
      actual.length < 3 ||
      !actual.every((v) => Number.isFinite(v) && v >= 0)
    ) {
      missing.push(key);
      continue;
    }
    const sorted = [...actual].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    if (median > item.medianMax) failed.push(key);
  }
  return { failed, missing };
}

export function checkObservations(path, planId, id, assertions) {
  try {
    const evidence = JSON.parse(readFileSync(path, 'utf8'));
    if (evidence?.planId === planId && evidence.id === id)
      return evaluate(assertions, evidence.observed);
  } catch {}
  return evaluate(assertions, undefined);
}
