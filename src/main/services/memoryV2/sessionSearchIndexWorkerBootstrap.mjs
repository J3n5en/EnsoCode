// Test/benchmark-only Node worker bootstrap: production uses electron-vite's `?modulePath`
// bundled worker, which resolves aliases and extensions at build time. This loader lets a
// worker_threads entry run the TypeScript source directly under Node's type stripping.
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../../..');

function pickFile(base) {
  for (const candidate of [base, `${base}.ts`, `${base}.mjs`, `${base}/index.ts`]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return base;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@shared/')) {
      const target = pickFile(path.join(srcRoot, 'shared', specifier.slice('@shared/'.length)));
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.startsWith('file:')
    ) {
      const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      const resolved = pickFile(base);
      if (resolved !== base) {
        return { url: pathToFileURL(resolved).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

await import('./sessionSearchIndexWorker.ts');
