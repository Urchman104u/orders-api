// Dependency-free lint: syntax check every file with the Node.js parser, plus
// a few house rules that matter for this service.
//   - no console.* in src/ (use the structured logger)
//   - no it.only / describe.only left in tests
//   - LF line endings, no tabs, no trailing whitespace, final newline
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const folders = ['src', 'test', 'scripts'];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (path.endsWith('.js')) yield path;
  }
}

const problems = [];
let checked = 0;
for (const folder of folders) {
  for (const file of walk(join(root, folder))) {
    checked += 1;
    const name = relative(root, file);
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) {
      problems.push(`${name}: syntax error\n${result.stderr.trim()}`);
      continue;
    }
    const text = readFileSync(file, 'utf8');
    if (text.includes('\r')) problems.push(`${name}: use LF line endings`);
    if (!text.endsWith('\n')) problems.push(`${name}: missing final newline`);
    text.split('\n').forEach((line, index) => {
      const at = `${name}:${index + 1}`;
      if (line.includes('\t')) problems.push(`${at}: tab character`);
      if (/\s+$/.test(line)) problems.push(`${at}: trailing whitespace`);
      if (folder === 'src' && /\bconsole\.\w+\(/.test(line)) problems.push(`${at}: use the logger, not console`);
      if (folder === 'test' && /\b(?:it|describe|test)\.only\(/.test(line)) problems.push(`${at}: remove .only`);
    });
  }
}

if (problems.length > 0) {
  process.stderr.write(`${problems.join('\n')}\n\nlint: ${problems.length} problem(s) in ${checked} file(s)\n`);
  process.exit(1);
}
process.stdout.write(`lint: ${checked} file(s) clean\n`);
