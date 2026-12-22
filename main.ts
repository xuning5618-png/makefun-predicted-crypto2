// Scorer entrypoint for Aurora Tide Quant.
//
// The make.fun scorer runs this file and then reads PREDICTED.json from
// the output directory to verify which predicted.gg agent this entry
// trades as. Everything the scorer needs is that one registration
// record, so this file stays deliberately small: resolve paths from
// this module's own location (the scorer's working directory is not
// the repository), create the output directory, copy the record over.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const requestedOut = process.env.MAKEFUN_OUTPUT_DIR || '/output';

let targetDir = requestedOut;
try {
  mkdirSync(targetDir, { recursive: true });
} catch {
  // A developer machine may not allow creating /output; fall back to a
  // folder beside this file so local runs still produce the record.
  targetDir = join(moduleDir, 'out');
  mkdirSync(targetDir, { recursive: true });
}

const destination = join(targetDir, 'PREDICTED.json');
copyFileSync(join(moduleDir, 'PREDICTED.json'), destination);
console.log(`aurora-tide-quant registration record written to ${destination}`);
