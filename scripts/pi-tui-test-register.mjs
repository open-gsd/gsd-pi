import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Vendored Pi tests import sibling TypeScript as .js. Vitest rewrites those
// specifiers for the files it loads; child processes and worker threads do not.
// This hook maps a relative .js import onto the sibling .ts file when one exists.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parentURL = context.parentURL;
    if (
      parentURL &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      specifier.endsWith('.js')
    ) {
      const candidate = join(dirname(fileURLToPath(parentURL)), specifier.slice(0, -'.js'.length) + '.ts');
      if (existsSync(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
