// Writes the OpenAPI document to a file, or with --check fails if the
// committed copy is out of date (CI runs the check, so docs/openapi.json can
// never drift from the code).
//
// Usage: node scripts/export-openapi.js <file> [--check]
import { readFileSync, writeFileSync } from 'node:fs';

import { buildOpenApi } from '../src/openapi.js';
import { readVersion } from '../src/server.js';

const [file, flag] = process.argv.slice(2);
if (!file) {
  process.stderr.write('Usage: node scripts/export-openapi.js <file> [--check]\n');
  process.exit(2);
}

const expected = `${JSON.stringify(buildOpenApi({ version: readVersion() }), null, 2)}\n`;

if (flag === '--check') {
  let current = '';
  try {
    current = readFileSync(file, 'utf8');
  } catch {
    // A missing file is reported as out of date below.
  }
  if (current !== expected) {
    process.stderr.write(`${file} is out of date. Run: npm run openapi\n`);
    process.exit(1);
  }
  process.stdout.write(`${file} is up to date\n`);
} else {
  writeFileSync(file, expected);
  process.stdout.write(`Wrote ${file}\n`);
}
