import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAllGuards } from './check_guards.mjs';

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

const BATCH_PARSE_SNIPPET = `
import fs from 'node:fs';
import vm from 'node:vm';
const files = JSON.parse(fs.readFileSync(0, 'utf8'));
const suspects = [];
for (const file of files) {
  try {
    let src = fs.readFileSync(file, 'utf8');
    if (src.startsWith('#!')) src = '//' + src.slice(2);
    new vm.SourceTextModule(src, { identifier: file });
  } catch {
    suspects.push(file);
  }
}
process.stdout.write(JSON.stringify(suspects));
`;

function verifyWithNodeCheck(candidateFiles) {
  let failed = 0;
  for (const file of candidateFiles) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    } catch (err) {
      failed += 1;
      const rel = path.relative(ROOT_DIR, file);
      const detail = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8').trim() : String(err.message);
      process.stderr.write(`Syntax check failed: ${rel}\n${detail}\n`);
    }
  }
  return failed;
}

const files = TARGET_DIRS.flatMap((rel) => collectJsFiles(path.join(ROOT_DIR, rel)));

let candidatesToVerify = files;
const batchRes = spawnSync(
  process.execPath,
  ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', BATCH_PARSE_SNIPPET],
  {
    input: JSON.stringify(files),
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  }
);

if (!batchRes.error && batchRes.status === 0) {
  try {
    const parsed = JSON.parse(batchRes.stdout);
    if (Array.isArray(parsed)) {
      candidatesToVerify = parsed;
    }
  } catch {}
}

const failed = verifyWithNodeCheck(candidatesToVerify);

if (failed > 0) {
  process.stderr.write(`Checked ${files.length} files, ${failed} failed.\n`);
  process.exit(1);
}

process.stdout.write(`Checked ${files.length} files.\n`);

const guardResult = runAllGuards(ROOT_DIR);
if (!guardResult.ok) {
  for (const err of guardResult.errors) {
    process.stderr.write(`Guard check failed: ${err}\n`);
  }
  process.exit(1);
}

process.stdout.write(
  `Structural guards passed (${guardResult.gates.importDag.moduleCount} core modules, ${guardResult.gates.agentsPaths.checkedPaths.length} doc gate refs).\n`
);
