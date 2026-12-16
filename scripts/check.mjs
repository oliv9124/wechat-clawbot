import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_DIRS = ['core', 'scripts', 'test', 'bin'];
const SKIP_DIRS = new Set(['node_modules', '.git']);

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, out);
    } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
      out.push(fullPath);
    }
  }
  return out;
}

const files = TARGET_DIRS.flatMap((rel) => collectJsFiles(path.join(ROOT_DIR, rel)));
let failed = 0;

for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed += 1;
    const rel = path.relative(ROOT_DIR, file);
    const detail = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8').trim() : String(err.message);
    process.stderr.write(`Syntax check failed: ${rel}\n${detail}\n`);
  }
}

if (failed > 0) {
  process.stderr.write(`Checked ${files.length} files, ${failed} failed.\n`);
  process.exit(1);
}

process.stdout.write(`Checked ${files.length} files.\n`);
