// Node resolves the main module through symlinks, including macOS /tmp and linked marketplaces.
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMain(url) {
  const main = process.argv[1];
  return Boolean(
    main && existsSync(main) && realpathSync(main) === realpathSync(fileURLToPath(url)),
  );
}
