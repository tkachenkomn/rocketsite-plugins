// PURPOSE: Capture immutable local Ardia references and measure changes outside approved regions.
// GREP_SUMMARY: screenshots PNG visual comparison SHA-256 masks evidence Ardia
// STRUCTURE: capture -> reference validation -> per-pair comparison and optional diagnostic
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMain } from './cli.mjs';

const bundled = new URL('./kit/img-diff.mjs', import.meta.url);
const { decodePng, diffImages, encodePng } = await import(
  existsSync(bundled)
    ? bundled
    : new URL('../../../../../.agentkit/bin/img-diff.mjs', import.meta.url)
);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function capture(session, file, mode = 'full') {
  if (
    !session ||
    session.startsWith('-') ||
    !file?.endsWith('.png') ||
    !['full', 'viewport'].includes(mode)
  )
    throw Error('Использование: node screenshots.mjs session file.png [full|viewport]');
  const temp = mkdtempSync(join(tmpdir(), 'rocketsite-capture-'));
  try {
    const output = join(temp, 'capture.png');
    try {
      execFileSync(
        'ardia',
        [
          'browse',
          '--session',
          session,
          'screenshot',
          ...(mode === 'full' ? ['--full'] : []),
          '--screenshot-format',
          'png',
          '--out',
          output,
        ],
        { stdio: 'pipe', timeout: 60000 },
      );
    } catch {
      throw Error('Ardia не смогла сохранить снимок. Проверьте сессию и страницу.');
    }
    const bytes = readFileSync(output);
    decodePng(bytes);
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    return { file, sha256: digest(bytes) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function compareScreenshots({ id, mode, reference, before, after, diffDir }) {
  const a = statSync(before);
  const b = statSync(after);
  if (a.dev === b.dev && a.ino === b.ino) throw Error('Снимите результат отдельно от эталона.');
  const bytes = readFileSync(before);
  if (digest(bytes) !== reference.sha256) throw Error('Эталон изменился после утверждения плана.');
  const original = decodePng(bytes);
  const captured = readFileSync(after);
  const current = decodePng(captured);
  const { width, height } = original;
  if (width !== Math.round(Number(id.split(':').at(-1)) * (reference.dpr ?? 1)))
    throw Error('Ширина эталона не соответствует плану и DPR.');
  if (current.width !== width || current.height !== height)
    return {
      id,
      error: 'Размеры снимков различаются',
      before: [width, height],
      after: [current.width, current.height],
    };

  // The port standard allows small rendering noise. A targeted change is exact outside its scope.
  const { changed, total, image } = diffImages(original, current, mode === 'port' ? 0.1 : 0);
  let expected = 0,
    excluded = 0;
  if (reference.areas?.length) {
    const mask = new Uint8Array(total);
    for (const area of reference.areas) {
      if (area.x + area.width > width || area.y + area.height > height)
        throw Error('Разрешённая область выходит за пределы снимка.');
      for (let y = area.y; y < area.y + area.height; y++) {
        const start = y * width + area.x;
        mask.fill(1, start, start + area.width);
      }
    }
    for (let i = 0; i < total; i++) {
      if (!mask[i]) continue;
      excluded++;
      // Agent Kit draws changes in red, unchanged pixels in greyscale.
      const offset = i * 4;
      if (
        image.data[offset] === 255 &&
        image.data[offset + 1] === 0 &&
        image.data[offset + 2] === 0
      ) {
        expected++;
        image.data.set([0, 120, 255, 255], offset);
      }
    }
    if (excluded === total) throw Error('Исключён весь снимок.');
  }
  const unexpected = changed - expected;
  const ratio = unexpected / (total - excluded);
  const result = {
    id,
    width,
    height,
    excluded,
    expected,
    unexpected,
    ratio,
    actualSha256: digest(captured),
  };
  if (ratio > (mode === 'port' ? 0.005 : 0))
    result.error = 'Превышен допустимый объём визуальных изменений';
  if (diffDir && changed) {
    result.diff = join(diffDir, digest(id).slice(0, 20) + '.png');
    writeFileSync(result.diff, encodePng(image), { flag: 'wx', mode: 0o600 });
  }
  return result;
}

if (isMain(import.meta.url)) {
  try {
    if (process.argv.length > 5) throw Error('Лишние аргументы.');
    console.log(JSON.stringify(capture(...process.argv.slice(2))));
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'Файл уже есть. Выберите новое имя.' : error.message);
    process.exitCode = 2;
  }
}
