import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isMain } from './cli.mjs';

// Runs inside the open preview. Arguments come from the operator, never from the page.
async function measure(profile) {
  await new Promise(requestAnimationFrame);
  await document.fonts.ready;
  await new Promise(requestAnimationFrame);

  const viewport = { width: innerWidth, height: innerHeight };
  const contentWidth = document.documentElement.clientWidth;
  const root = document.querySelector(profile.scope);
  const findings = [];
  const tolerance = 2;
  const report = (kind, selector, details = {}) => findings.push({ kind, selector, ...details });
  const identify = (element) => {
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      if (node.id) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      const index = Array.prototype.indexOf.call(node.parentElement?.children ?? [], node) + 1;
      parts.unshift(node.localName + (index ? ':nth-child(' + index + ')' : ''));
      if (node === document.body) break;
    }
    return parts.join(' > ');
  };
  const hidden = (element) => {
    if (location.pathname.startsWith('/preview/') && element.closest('body > .preview-banner'))
      return true;
    if (element.closest('[hidden],[aria-hidden="true"]')) return true;
    // Text ranges can have geometry inside closed disclosures or clipped skip links.
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true;
    for (let p = element; p; p = p.parentElement) {
      if (
        p.localName === 'details' &&
        !p.open &&
        p !== element &&
        !p.querySelector(':scope > summary')?.contains(element)
      )
        return true;
      const style = getComputedStyle(p);
      if (style.clipPath === 'inset(50%)' || /^rect\(0px,? 0px,? 0px,? 0px\)$/u.test(style.clip))
        return true;
      if (p.matches('a[href^="#"]:not(:focus)') && ['fixed', 'absolute'].includes(style.position)) {
        const box = p.getBoundingClientRect();
        if (
          box.right <= 0 ||
          (box.bottom <= 0 && (style.position === 'fixed' || box.bottom + scrollY <= 0))
        )
          return true;
      }
      if (p === root) break;
    }
    return false;
  };
  const visible = (element) => {
    if (hidden(element)) return false;
    if (profile.ignore && element.closest(profile.ignore)) return false;
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return (
      box.width > 1 && box.height > 1 && style.visibility === 'visible' && Number(style.opacity) > 0
    );
  };
  const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
  if ((status && status >= 400) || (location.pathname.startsWith('/preview/') && status !== 200)) {
    report('unexpected_response', profile.scope, { status });
    return { status: 'incomplete', path: location.pathname, viewport, findings };
  }
  if (!root || !visible(root) || root.matches(':empty')) {
    report('scope_unavailable', profile.scope);
    return { status: 'incomplete', path: location.pathname, viewport, findings };
  }

  function checkScrolledWidth(element) {
    if (element.clientWidth === 0) return;
    const overshoot = element.scrollWidth - element.clientWidth;
    if (overshoot > tolerance) report('horizontal_scroll', identify(element), { px: overshoot });
  }
  if (!root.closest('dialog, [popover]')) checkScrolledWidth(document.documentElement);
  if (root !== document.documentElement) checkScrolledWidth(root);

  const images = [...root.querySelectorAll('img[src],img[srcset],picture img')];
  const pending = images.filter((img) => !img.complete && visible(img) && img.loading !== 'lazy');
  if (pending.length) {
    await Promise.race([
      Promise.allSettled(pending.map((img) => img.decode())),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }
  const lines = [];
  const clipped = new Set();
  // A pinned bar, open menu or dialog covers the scrolling document. Keep
  // comparing *within* the bar/menu, including its buttons and phone number.
  const panels = new Set();
  for (const trigger of root.querySelectorAll('[aria-expanded=true][aria-controls]')) {
    for (const id of trigger.getAttribute('aria-controls').split(/\s+/u)) {
      const panel = document.getElementById(id);
      if (!panel || !visible(panel)) continue;
      for (let host = panel; host && host !== root; host = host.parentElement) {
        if (host !== panel && !host.contains(trigger)) continue;
        if (['fixed', 'absolute'].includes(getComputedStyle(host).position)) {
          panels.add(host);
          break;
        }
      }
    }
  }
  const pinned = (element, style) => {
    if (style.position !== 'sticky') return false;
    let scroller = element.parentElement;
    while (scroller && !/auto|scroll|hidden/u.test(getComputedStyle(scroller).overflowY))
      scroller = scroller.parentElement;
    const top = scroller ? scroller.getBoundingClientRect().top + scroller.clientTop : 0;
    const bottom = top + (scroller?.clientHeight ?? innerHeight);
    const box = element.getBoundingClientRect();
    return (
      (style.top !== 'auto' && Math.abs(box.top - top - parseFloat(style.top)) <= tolerance) ||
      (style.bottom !== 'auto' &&
        Math.abs(bottom - box.bottom - parseFloat(style.bottom)) <= tolerance)
    );
  };
  const layers = new Map();
  const layerFor = (element) => {
    if (!element || element === root) return root;
    if (layers.has(element)) return layers.get(element);
    const style = getComputedStyle(element);
    const overlay =
      panels.has(element) ||
      element.matches(
        'dialog,[popover],[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tooltip]',
      ) ||
      style.position === 'fixed' ||
      pinned(element, style);
    const layer = overlay ? element : layerFor(element.parentElement);
    layers.set(element, layer);
    return layer;
  };
  const overflowByElement = new Map();
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const element = node.parentElement;
    if (!node.textContent.trim() || !visible(element) || element.closest('script, style, svg'))
      continue;
    // Compare text to its nearest formatting box, including min-width:0 grid and flex items.
    let boxOwner = element;
    while (boxOwner !== root && /^(inline|contents)$/u.test(getComputedStyle(boxOwner).display)) {
      boxOwner = boxOwner.parentElement;
    }
    const box = boxOwner.getBoundingClientRect();
    range.selectNodeContents(node);
    const fragments = [...range.getClientRects()].filter(
      (rect) => rect.width > 1 && rect.height > 1,
    );
    const layer = layerFor(element);
    for (const rect of fragments) {
      lines.push({ rect, element, layer });
      for (let p = boxOwner; p; p = p.parentElement) {
        const style = getComputedStyle(p);
        if (['clip', 'hidden'].includes(style.overflowY) && style.display !== 'inline') {
          const bounds = p.getBoundingClientRect();
          if (rect.top < bounds.top - tolerance || rect.bottom > bounds.bottom + tolerance)
            clipped.add(p);
        }
        if (p === root || p === layer) break;
      }
    }
    const overshoot = Math.max(
      0,
      ...fragments.map((line) =>
        Math.max(Math.max(box.left, 0) - line.left, line.right - Math.min(box.right, contentWidth)),
      ),
    );
    if (overshoot > tolerance) {
      overflowByElement.set(boxOwner, Math.max(overshoot, overflowByElement.get(boxOwner) ?? 0));
    }
  }
  for (const [element, pixels] of overflowByElement) {
    report('text_outside_box', identify(element), { px: Math.round(pixels) });
  }

  for (const el of clipped) report('text_clipped', identify(el));
  // Only compare rows occupying the same vertical strip and the same visual layer.
  // A dialog may cover its background. Two lines inside it still must not intersect.
  const overlaps = new Set();
  lines.sort((a, b) => a.rect.top - b.rect.top);
  for (const [i, a] of lines.entries()) {
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j];
      if (b.rect.top >= a.rect.bottom - tolerance) break;
      if (a.layer !== b.layer) continue;
      const dx = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const dy = Math.min(a.rect.bottom, b.rect.bottom) - b.rect.top;
      if (
        dx <= tolerance ||
        dy <= Math.max(tolerance, Math.min(a.rect.height, b.rect.height) * 0.35)
      )
        continue;
      const [first, second] = [identify(a.element), identify(b.element)].sort();
      const pair = JSON.stringify([first, second]);
      if (overlaps.has(pair)) continue;
      overlaps.add(pair);
      report('text_overlap', first, {
        other: second,
        width: Math.round(dx),
        height: Math.round(dy),
      });
    }
  }
  for (const img of images) {
    if (
      hidden(img) ||
      (profile.ignore && img.closest(profile.ignore)) ||
      getComputedStyle(img).visibility !== 'visible'
    )
      continue;
    if (img.complete && !img.naturalWidth) report('image_broken', identify(img));
    if (!img.complete && visible(img)) report('image_pending', identify(img));
  }

  for (const check of profile.checks) {
    const containers = check.container
      ? Array.from(root.querySelectorAll(check.container)).filter(visible)
      : [root];
    if (containers.length === 0 && !check.optionalContainer) {
      report('container_missing', check.container);
    }
    for (const container of containers) {
      const items = Array.from(container.querySelectorAll(check.selector)).filter(visible);
      if (items.length === 0) {
        report('element_missing', check.selector, { container: identify(container) });
      }
      for (const item of items) {
        if (
          check.expectedText !== undefined &&
          item.textContent.replace(/\s+/gu, ' ').trim() !== check.expectedText
        )
          report('text_mismatch', identify(item));
        if (check.attribute && item.getAttribute(check.attribute.name) !== check.attribute.value)
          report('attribute_mismatch', identify(item));
        const available = container.getBoundingClientRect().width;
        const width = item.getBoundingClientRect().width;
        const minimum = Math.max(
          available * (check.minWidthRatio ?? 0),
          Math.min(available, check.minWidthPx ?? 0),
        );
        if (width + tolerance < minimum) {
          report('narrow_column', identify(item), {
            px: Math.round(width),
            expectedMinPx: Math.round(minimum),
            container: identify(container),
          });
        }
      }
    }
  }

  return {
    status: findings.some((item) => item.kind === 'image_pending')
      ? 'incomplete'
      : findings.length
        ? 'failed'
        : 'passed',
    path: location.pathname,
    viewport,
    findings,
  };
}

function readProfile(path) {
  const profile = path ? JSON.parse(readFileSync(path, 'utf8')) : {};
  if (
    !profile ||
    typeof profile !== 'object' ||
    Array.isArray(profile) ||
    Object.keys(profile).some((key) => !['scope', 'ignore', 'checks'].includes(key))
  ) {
    throw Error('Профиль вёрстки должен содержать scope, ignore или checks.');
  }
  const result = {
    scope: profile.scope ?? 'body',
    ignore: profile.ignore,
    checks: profile.checks ?? [],
  };
  if (
    typeof result.scope !== 'string' ||
    !result.scope.trim() ||
    (result.ignore !== undefined && typeof result.ignore !== 'string') ||
    !Array.isArray(result.checks) ||
    result.checks.some(
      (check) =>
        !check ||
        typeof check.selector !== 'string' ||
        !check.selector.trim() ||
        Object.keys(check).some(
          (key) =>
            ![
              'selector',
              'container',
              'optionalContainer',
              'minWidthRatio',
              'minWidthPx',
              'expectedText',
              'attribute',
            ].includes(key),
        ) ||
        (check.container !== undefined &&
          (typeof check.container !== 'string' || !check.container.trim())) ||
        (check.optionalContainer !== undefined && typeof check.optionalContainer !== 'boolean') ||
        (check.expectedText !== undefined && typeof check.expectedText !== 'string') ||
        (check.attribute !== undefined &&
          (!check.attribute ||
            typeof check.attribute.name !== 'string' ||
            !check.attribute.name.trim() ||
            typeof check.attribute.value !== 'string')) ||
        (check.minWidthPx !== undefined &&
          (!Number.isFinite(check.minWidthPx) || check.minWidthPx <= 0)) ||
        (check.minWidthRatio !== undefined &&
          (typeof check.minWidthRatio !== 'number' ||
            !(check.minWidthRatio > 0 && check.minWidthRatio <= 1))),
    )
  ) {
    throw Error('Некорректный профиль вёрстки. Проверьте селекторы и доли ширины.');
  }
  return result;
}

export function checkLayout(session, profilePath, ...extra) {
  if (!session || session.startsWith('-') || extra.length) {
    throw Error('Использование: node check-layout.mjs <сессия Ardia> [профиль.json]');
  }
  const input = `(${measure.toString()})(${JSON.stringify(readProfile(profilePath))})`;
  const output = execFileSync(
    'ardia',
    ['browse', '--session', session, 'eval', '--stdin', '--json'],
    {
      input,
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const { success, data } = JSON.parse(output);
  if (!success || !data?.result?.status) throw Error('Ardia не вернула замер вёрстки.');
  return data.result;
}
if (isMain(import.meta.url))
  try {
    const report = checkLayout(...process.argv.slice(2));
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = { passed: 0, failed: 1, incomplete: 2 }[report.status] ?? 2;
  } catch (error) {
    const message =
      error instanceof Error && !('status' in error)
        ? error.message
        : 'Не удалось измерить вёрстку в Ardia. Проверьте сессию и открытый предпросмотр.';
    process.stderr.write(message + '\n');
    process.exitCode = 2;
  }
