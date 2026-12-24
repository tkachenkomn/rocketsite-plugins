// Measure one prepared test build in a disposable Ardia tab. Read the private
// address from stdin. Never put it in argv, stderr or the evidence file.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { checkAsset } from './lib/rocketsite-asset-check.mjs';

const session = `speed-${randomUUID()}`;
const profiles = {
  desktop: { width: 1440, height: 900, cpu: 1, latency: 0, down: -1, up: -1 },
  mobile: { width: 390, height: 844, cpu: 4, latency: 150, down: 200000, up: 90000 },
};

function browse(args, params) {
  const result = spawnSync('ardia', ['browse', '--session', session, ...args, '--json'], {
    encoding: 'utf8',
    timeout: 35000,
    input: params && JSON.stringify(params),
  });
  if (result.status !== 0) throw Error(`Ardia failed: ${args.slice(0, 2).join(' ')}`);
  let reply;
  try {
    reply = JSON.parse(result.stdout);
  } catch {
    throw Error('Invalid Ardia response');
  }
  if (!reply.success) throw Error('No response from Ardia');
  return reply.data;
}

function cdp(method, params = {}) {
  return browse(['cdp', method, '--params', '-'], params).result;
}

function evaluate(expression, awaitPromise = false) {
  const reply = cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (reply.exceptionDetails) throw Error('Page measurement failed');
  return reply.result.value;
}

// Inject before parsing, so even the first paint and shifts during font
// replacement are observed. Measure the largest CLS session window.
function observe(selector) {
  const stats = { cls: 0, maxLongTask: 0 };
  window.__rsSpeed = stats;
  // Measure the first frame with a laid-out target, including late CMS entries.
  // This is a readiness signal, not proof that images have been decoded.
  if (selector && location.protocol !== 'about:') {
    const check = () => {
      const target = document.querySelector(selector);
      if (
        target?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        target.getClientRects().length
      ) {
        stats.contentFrame = Math.round(performance.now());
      } else requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }
  let start = -Infinity;
  let last = -Infinity;
  let total = 0;
  for (const type of ['largest-contentful-paint', 'layout-shift', 'longtask']) {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (type === 'largest-contentful-paint') {
          stats.lcp = Math.round(entry.startTime);
          stats.element = entry.element?.tagName;
        } else if (type === 'longtask') {
          stats.maxLongTask = Math.max(stats.maxLongTask, Math.round(entry.duration));
        } else if (!entry.hadRecentInput) {
          if (entry.startTime - last >= 1000 || entry.startTime - start >= 5000) {
            start = entry.startTime;
            total = 0;
          }
          last = entry.startTime;
          total += entry.value;
          stats.cls = Math.max(stats.cls, total);
        }
      }
    }).observe({ type, buffered: true });
  }
  performance.setResourceTimingBufferSize(2000);
}

// This function runs in the page. Do not export URLs or server headers. Without
// Timing-Allow-Origin a cross-origin response can hide all of its byte counts.
export function delivery(nav, assets) {
  const cachedAssets = assets.filter((r) => r.transferSize === 0 && r.decodedBodySize > 0).length;
  const transferred = assets.filter((r) => r.transferSize > 0);
  return {
    protocol: nav.nextHopProtocol,
    dnsMs: Math.round(nav.domainLookupEnd - nav.domainLookupStart),
    connectionMs: Math.round(nav.connectEnd - nav.connectStart),
    htmlTransferBytes: nav.transferSize,
    htmlMs: Math.round(nav.responseEnd - nav.responseStart),
    afterHtmlMs: Math.round(nav.loadEventEnd - nav.responseEnd),
    domWaitMs: Math.round(nav.domContentLoadedEventStart - nav.domInteractive),
    cachedAssets,
    unknownAssets: assets.length - cachedAssets - transferred.length,
    knownAssetBytes: transferred.reduce((total, r) => total + r.transferSize, 0),
  };
}

// Closed product dialogs and photo viewers assign their image on open.
// A failed request is still a failure even when its image is hidden.
export function brokenImage(image) {
  if (!image.complete || image.naturalWidth) return false;
  return Boolean(
    image.currentSrc ||
      image.hasAttribute('src') ||
      image.hasAttribute('srcset') ||
      image.getClientRects().length,
  );
}

function sample(deliveryStats, isBroken) {
  const nav = performance.getEntriesByType('navigation')[0];
  const assets = performance.getEntriesByType('resource').filter((r) => /^https?:/.test(r.name));
  return {
    ...window.__rsSpeed,
    ...deliveryStats(nav, assets),
    visible: document.visibilityState === 'visible',
    width: innerWidth,
    status: nav.responseStatus,
    ttfb: Math.round(nav.responseStart),
    fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
    load: Math.round(nav.loadEventEnd),
    htmlBytes: nav.encodedBodySize,
    assets: assets.length,
    svg: assets.filter((r) => new URL(r.name).pathname.endsWith('.svg')).length,
    fonts: assets.filter((r) => new URL(r.name).pathname.endsWith('.woff2')).length,
    broken: [...document.images].filter(isBroken).length,
  };
}

async function navigate(url) {
  const result = cdp('Page.navigate', { url });
  if (result.errorText) throw Error('Navigation failed');
  const ready = `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`;
  const deadline = Date.now() + 60000;
  while (!evaluate(ready)) {
    if (Date.now() >= deadline) throw Error('Navigation timeout or unexpected redirect');
    await wait(200);
  }
}

// Reverse the order every pass so one build does not always get a primed
// connection. The local copies must include their corresponding static assets.
async function measure(urls, repeats, selector) {
  const targetHash = selector ? createHash('sha256').update(selector).digest('hex') : undefined;
  const paired = urls.length === 2;
  const controlled = paired || mode === 'public';
  browse(['open', 'about:blank']);
  cdp('Page.enable');
  cdp('Network.enable');
  cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `(${observe})(${JSON.stringify(selector ?? null)})`,
  });
  for (const [device, p] of Object.entries(profiles)) {
    cdp('Emulation.setDeviceMetricsOverride', {
      width: p.width,
      height: p.height,
      deviceScaleFactor: 1,
      mobile: device === 'mobile',
    });
    cdp('Emulation.setCPUThrottlingRate', { rate: p.cpu });
    cdp('Network.emulateNetworkConditions', {
      offline: false,
      latency: controlled && device === 'desktop' ? 40 : p.latency,
      downloadThroughput: controlled && device === 'desktop' ? 2500000 : p.down,
      uploadThroughput: controlled && device === 'desktop' ? 500000 : p.up,
    });
    for (const cache of ['cold', 'warm']) {
      // Do not erase the user's browser cache. A bypass is not a cold TLS connection.
      cdp('Network.setCacheDisabled', { cacheDisabled: cache === 'cold' });
      if (cache === 'warm') {
        for (const url of urls) await navigate(url);
      }
      for (let i = 0; i < repeats; i++) {
        const order = paired && i % 2 === 1 ? [1, 0] : urls.map((_, index) => index);
        for (const index of order) {
          const url = urls[index];
          await navigate('about:blank');
          await navigate(url);
          await wait(700);
          const row = evaluate(`(${sample})(${delivery}, ${brokenImage})`);
          if (
            row.status !== 200 ||
            !row.visible ||
            row.width !== p.width ||
            (selector && !row.contentFrame) ||
            !row.load ||
            !row.fcp ||
            !row.lcp ||
            !row.htmlBytes
          )
            throw Error('Incomplete or background sample');
          const variant = paired ? ['before', 'after'][index] : undefined;
          console.log(JSON.stringify({ device, cache, index: i, variant, targetHash, ...row }));
          if (row.broken) throw Error('Broken images in measured page');
        }
      }
    }
  }
}

function stats(rows, field) {
  const values = rows.map((row) => row[field]).sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return { median: (values[mid] + values[values.length - 1 - mid]) / 2, worst: values.at(-1) };
}

export function compare(before, after, factor) {
  const count = before.length / 4;
  if (
    !Number.isInteger(count) ||
    count < 5 ||
    after.length !== before.length ||
    !Number.isFinite(factor) ||
    factor < 1
  )
    throw Error('Invalid sample count or factor');
  const targetHash = before[0].targetHash;
  const target = targetHash !== undefined;
  if (target && !/^[a-f0-9]{64}$/u.test(targetHash)) throw Error('Invalid target hash');
  const milestones = target ? ['lcp', 'load', 'contentFrame'] : ['lcp', 'load'];
  // Old evidence predates the breakdown. Never turn missing data into zero.
  const diagnostics = [
    'dnsMs',
    'connectionMs',
    'htmlTransferBytes',
    'htmlMs',
    'afterHtmlMs',
    'domWaitMs',
    'cachedAssets',
    'unknownAssets',
    'knownAssetBytes',
  ].filter((key) =>
    [before, after].every((rows) => rows.every((r) => Number.isFinite(r[key]) && r[key] >= 0)),
  );
  const groups = [];
  for (const [device, profile] of Object.entries(profiles)) {
    for (const cache of ['cold', 'warm']) {
      const [a, b] = [before, after].map((rows) => {
        const subset = rows
          .filter((r) => r.device === device && r.cache === cache)
          .sort((x, y) => x.index - y.index);
        if (
          subset.length !== count ||
          subset.some(
            (r, i) =>
              r.index !== i ||
              r.width !== profile.width ||
              r.targetHash !== targetHash ||
              (!target && r.contentFrame !== undefined) ||
              r.status !== 200 ||
              r.visible !== true ||
              r.broken !== 0 ||
              ![r.fcp, r.htmlBytes, ...milestones.map((key) => r[key])].every(
                (n) => Number.isFinite(n) && n > 0,
              ) ||
              ![r.assets, r.ttfb, r.cls].every((n) => Number.isFinite(n) && n >= 0),
          )
        )
          throw Error(`Invalid ${device} ${cache} group`);
        return Object.fromEntries(
          ['ttfb', 'fcp', ...milestones, 'cls', 'assets', 'htmlBytes', ...diagnostics].map(
            (field) => [field, stats(subset, field)],
          ),
        );
      });
      // Do not average warm and cold results or count bytes as elapsed time.
      const pass =
        b.cls.worst < 0.1 &&
        milestones.every(
          (key) => a[key].median / b[key].median >= factor && b[key].worst <= a[key].worst,
        );
      groups.push({ device, cache, pass, before: a, after: b });
    }
  }
  return { factor, count, pass: groups.every((group) => group.pass), groups };
}

function readSamples(file) {
  return readFileSync(file, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}

function readUrl(value, mode) {
  const input = URL.parse(value);
  if (
    !input ||
    input.username ||
    input.password ||
    input.search ||
    input.hash ||
    !(
      (mode !== 'pair' &&
        mode !== 'public' &&
        input.protocol === 'https:' &&
        /^\/test-site\/[a-f0-9]{64}\//.test(input.pathname)) ||
      (mode === 'public' &&
        input.protocol === 'https:' &&
        !input.pathname.startsWith('/test-site/')) ||
      (mode !== 'public' &&
        input.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(input.hostname))
    )
  ) {
    throw Error('Unexpected address for this measurement mode');
  }
  return input.href;
}

export function inputUrls(mode, text) {
  const urls = text
    .trim()
    .split(/\r?\n/)
    .map((line) => readUrl(line, mode));
  if (urls.length !== (mode === 'pair' ? 2 : 1) || new Set(urls).size !== urls.length)
    throw Error('Unexpected or duplicate input URL');
  return urls;
}

export function comparePair(rows, factor) {
  const before = rows.filter((r) => r.variant === 'before');
  const after = rows.filter((r) => r.variant === 'after');
  if (before.length + after.length !== rows.length) throw Error('Unexpected variant');
  return compare(before, after, factor);
}

const main = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
const mode = process.argv[2];
if (main && (mode === 'glyph' || mode === 'picture')) {
  browse(['open', 'about:blank']);
  try {
    const report = checkAsset(mode, process.argv.slice(3), (expression) =>
      evaluate(expression, true),
    );
    console.log(JSON.stringify(report, null, 2));
    if (!report.pass) process.exitCode = 1;
  } finally {
    browse(['close']);
  }
} else if (main && (mode === 'compare' || mode === 'compare-pair')) {
  const rows = readSamples(process.argv[3]);
  const report =
    mode === 'compare-pair'
      ? comparePair(rows, Number(process.argv[4] ?? 1))
      : compare(rows, readSamples(process.argv[4]), Number(process.argv[5] ?? 1));
  console.log(JSON.stringify(report, null, 2));
  if (!report.pass) process.exitCode = 1;
} else if (main) {
  const position = mode === 'pair' || mode === 'public' ? 3 : 2;
  const repeats = Number(process.argv[position] ?? 5);
  if (!Number.isSafeInteger(repeats) || repeats < 5) throw Error('At least five samples required');
  const urls = inputUrls(mode, readFileSync(0, 'utf8'));
  try {
    await measure(urls, repeats, process.argv[position + 1]);
  } finally {
    browse(['close']);
  }
}
