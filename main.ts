// Entry point for the make.fun scorer: copies PREDICTED.json (the agent
// registration record for predicted.gg) into the output directory.
// Paths resolve from this file's own URL (import.meta.url), never from the
// process working directory, because the scoring environment runs cwd=/.
// Usage: MAKEFUN_OUTPUT_DIR=./out node main.ts
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const preferred = process.env.MAKEFUN_OUTPUT_DIR || '/output';

let outDir = preferred;
try {
  mkdirSync(outDir, { recursive: true });
} catch {
  // Local runs may not be able to create /output; fall back beside main.ts.
  outDir = join(here, 'out');
  mkdirSync(outDir, { recursive: true });
}

copyFileSync(join(here, 'PREDICTED.json'), join(outDir, 'PREDICTED.json'));
console.log('aurora-tide-quant: PREDICTED.json copied ->', join(outDir, 'PREDICTED.json'));
