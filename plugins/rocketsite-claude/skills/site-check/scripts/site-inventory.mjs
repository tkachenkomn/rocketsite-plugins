// PURPOSE: Discover states on an already open page without activating controls or submitting forms.
// GREP_SUMMARY: Ardia inventory RocketSite private preview tabs dialogs details inactive hidden forms
import { execFileSync } from 'node:child_process';
import { isMain } from './cli.mjs';

function inspect(selector) {
  const root = document.querySelector(selector);
  const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
  if ((status && status >= 400) || (location.pathname.startsWith('/preview/') && status !== 200))
    return null;
  if (
    !root?.getClientRects().length ||
    root.matches(':empty') ||
    getComputedStyle(root).visibility !== 'visible'
  )
    return null;
  const all = (query) => [...root.querySelectorAll(query)];
  const identifier = (element, index) => {
    const id = element.id || element.closest('dialog, [role=dialog], section[id], article[id]')?.id;
    return element.id ? 'id-' + element.id : (id ? id + '-' : '') + String(index + 1);
  };
  const states = [];
  const hiddenTriggers = [];
  const controls = all('[popovertarget],[aria-controls],[data-open]');
  const rendered = (el) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getClientRects().length > 0;
  for (const [kind, query] of Object.entries({
    tab: '[role=tab]',
    dialog: 'dialog,[role=dialog],[role=alertdialog]',
    popover: '[popover]:not(dialog,[role=dialog],[role=alertdialog])',
    disclosure: 'details',
    expandable: '[aria-expanded]:not([role=tab],summary)',
    form: 'form',
  })) {
    for (const [index, element] of all(query).entries()) {
      const name = kind + '-' + identifier(element, index);
      states.push(name);
      if (kind === 'expandable' && !rendered(element)) hiddenTriggers.push(name);
      if (element.id && ['dialog', 'popover'].includes(kind)) {
        const triggers = controls.filter(
          (button) =>
            !element.contains(button) &&
            ['popovertarget', 'aria-controls', 'data-open'].some((attr) =>
              button.getAttribute(attr)?.split(/\s+/u).includes(element.id),
            ),
        );
        if (triggers.length && !triggers.some(rendered)) hiddenTriggers.push(name);
      }
    }
  }
  // CSSOM serializes queries in either range or min/max syntax. CSS media
  // em/rem use the browser's initial font size, not the page's root font size.
  const edges = new Set();
  let unreadableSheets = 0;
  const inspectMedia = (media) => {
    for (const match of (media?.mediaText ?? '').matchAll(
      /(?:^|[(\s])(?:min-|max-)?width\s*(?::|[<>]=?|=)\s*(\d+(?:\.\d+)?)(px|r?em)\b/giu,
    )) {
      const width = Math.round(Number(match[1]) * (match[2] === 'px' ? 1 : 16));
      if (width >= 320 && width <= 1920) edges.add(width);
    }
  };
  const seenSheets = new Set();
  const scan = (sheet) => {
    if (!sheet || seenSheets.has(sheet)) return;
    seenSheets.add(sheet);
    try {
      inspectMedia(sheet.media);
      for (const rule of sheet.cssRules ?? []) {
        if (rule.styleSheet) scan(rule.styleSheet);
        if (rule.media || rule.cssRules?.length) scan(rule);
      }
    } catch {
      unreadableSheets++;
    }
  };
  for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) scan(sheet);
  const forms = all('form').map((form, index) => ({
    state: 'form-' + identifier(form, index),
    dialog: form.closest('dialog,[role=dialog]')?.id || null,
    noValidate: form.noValidate || [...form.elements].some((el) => el.formNoValidate),
    contactFields: [...form.elements].some((el) => el.type === 'tel' || el.type === 'email'),
    checkboxes: [...form.elements]
      .filter((el) => el.type === 'checkbox' && el.required)
      .map((el) => ({
        checked: el.defaultChecked,
        disabled: el.matches(':disabled'),
        hiddenStep: !!el.closest('[hidden],[aria-hidden=true]'),
      })),
  }));
  const targets = all('[aria-controls],[popovertarget]').flatMap((el) =>
    [el.getAttribute('aria-controls'), el.getAttribute('popovertarget')]
      .filter(Boolean)
      .flatMap((value) => value.split(/\s+/u).filter(Boolean)),
  );
  const ids = all('[id]').map((el) => el.id);
  const seen = new Set();
  const duplicates = new Set();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  const links = all('a[href]')
    .filter((a) => a.origin === location.origin)
    .map((a) => a.pathname);
  return {
    path: location.pathname,
    responseStatus: status,
    width: innerWidth,
    scope: selector,
    linkedPaths: [...new Set(links)].sort(),
    states,
    hiddenTriggers,
    breakpoints: [...edges].sort((a, b) => a - b),
    unreadableSheets,
    forms,
    counts: {
      buttons: all('button,[role=button]').length,
      links: all('a[href]').length,
      iframes: all('iframe').length,
    },
    duplicateIds: [...duplicates],
    missingTargets: [...new Set(targets.filter((id) => !document.getElementById(id)))],
  };
}

export function readInventory(session, selector = 'body', ...extra) {
  if (!session || session.startsWith('-') || extra.length)
    throw Error('Использование: node site-inventory.mjs <сессия Ardia> [селектор]');
  const input = '(' + inspect.toString() + ')(' + JSON.stringify(selector) + ')';
  const result = JSON.parse(
    execFileSync('ardia', ['browse', '--session', session, 'eval', '--stdin', '--json'], {
      input,
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  );
  if (!result.success || !result.data?.result)
    throw Error('Проверьте ответ HTTP, доступ к предпросмотру и контейнер страницы.');
  return result.data.result;
}

if (isMain(import.meta.url)) {
  try {
    console.log(JSON.stringify(readInventory(...process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(
      error instanceof Error && !('status' in error) && !(error instanceof SyntaxError)
        ? error.message
        : 'Не удалось прочитать структуру страницы в Ardia.',
    );
    process.exitCode = 2;
  }
}
