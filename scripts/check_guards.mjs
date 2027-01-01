import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MEMORY_MAX_CHARS, charCount } from '../core/memory_config.js';
import {
  MAX_RULES_FILES,
  RULE_MAX_CHARS,
  TOTAL_RULES_MAX_CHARS,
  hasRuleTriggerFrontmatter,
  stripRuleFrontmatter,
} from '../core/routine/memory_loader.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Explicit 1-entry legacy cycle ratchet from trunk; shrinks to 0 when broken.
export const LEGACY_IMPORT_CYCLES = Object.freeze([
  'core/routine/commands.js -> core/routine/merger.js',
]);

export const DAEMON_ENTRYPOINTS = Object.freeze([
  'core/routine_server.js',
  'core/scheduler.js',
  'core/manager.js',
  'core/monitor.js',
]);

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__']);

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function collectCoreJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCoreJsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function stripCommentsForImports(source) {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return withoutBlock
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

export function extractStaticImports(sourceText) {
  const cleaned = stripCommentsForImports(String(sourceText ?? ''));
  const specs = [];
  const patterns = [
    /(?:^|[;\n])\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|[;\n])\s*export\s+(?:\*|\*\s+as\s+[A-Za-z0-9_$]+|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (let m = re.exec(cleaned); m; m = re.exec(cleaned)) {
      if (m[1]) specs.push(m[1]);
    }
  }
  return [...new Set(specs)];
}

function resolveRelativeCoreImport(fromFile, spec, repoRoot) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, `${base}.mjs`, path.join(base, 'index.js')];
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) {
        return toPosix(path.relative(repoRoot, cand));
      }
    } catch {}
  }
  return toPosix(path.relative(repoRoot, base));
}

function isLowerLayerModule(relPosix) {
  return /^core\/brains\/.+\.js$/.test(relPosix) || relPosix === 'core/routine/memory_loader.js';
}

function enumerateElementaryCycles(graph, maxCycles = 50) {
  const nodes = [...graph.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const cycles = [];

  for (const start of nodes) {
    if (cycles.length >= maxCycles) break;
    const rev = new Map();
    for (const u of nodes) {
      if (u < start) continue;
      for (const v of graph.get(u) || []) {
        if (v < start || !graph.has(v)) continue;
        if (!rev.has(v)) rev.set(v, []);
        rev.get(v).push(u);
      }
    }

    const canReachStart = new Set();
    const queue = [];
    for (const pred of rev.get(start) || []) {
      canReachStart.add(pred);
      queue.push(pred);
    }
    while (queue.length > 0) {
      const curr = queue.shift();
      for (const prev of rev.get(curr) || []) {
        if (!canReachStart.has(prev)) {
          canReachStart.add(prev);
          queue.push(prev);
        }
      }
    }
    if (!canReachStart.size) continue;

    const pathStack = [start];
    const onStack = new Set([start]);

    const dfs = (u) => {
      if (cycles.length >= maxCycles) return;
      for (const v of graph.get(u) || []) {
        if (v === start) {
          cycles.push([...pathStack]);
        } else if (v > start && !onStack.has(v) && canReachStart.has(v)) {
          onStack.add(v);
          pathStack.push(v);
          dfs(v);
          pathStack.pop();
          onStack.delete(v);
        }
      }
    };

    dfs(start);
  }

  return cycles;
}

function findShortestChain(graph, startNode, targetSet) {
  const queue = [[startNode]];
  const visited = new Set([startNode]);
  while (queue.length > 0) {
    const chain = queue.shift();
    const curr = chain[chain.length - 1];
    for (const next of graph.get(curr) || []) {
      if (targetSet.has(next)) {
        return [...chain, next];
      }
      if (!visited.has(next) && graph.has(next)) {
        visited.add(next);
        queue.push([...chain, next]);
      }
    }
  }
  return null;
}

export function checkImportDag(repoRoot = ROOT_DIR, { legacyCycles = LEGACY_IMPORT_CYCLES } = {}) {
  const coreDir = path.join(repoRoot, 'core');
  const files = collectCoreJsFiles(coreDir);
  const graph = new Map();
  const errors = [];

  for (const full of files) {
    const rel = toPosix(path.relative(repoRoot, full));
    const src = fs.readFileSync(full, 'utf8');
    const specs = extractStaticImports(src);
    const deps = [];
    for (const spec of specs) {
      const target = resolveRelativeCoreImport(full, spec, repoRoot);
      if (target && target.startsWith('core/')) {
        deps.push(target);
      }
    }
    graph.set(rel, [...new Set(deps)].sort());
  }

  const legacySet = new Set(legacyCycles);
  const seenLegacy = new Set();
  const rawCycles = enumerateElementaryCycles(graph);
  const cycleKeys = rawCycles.map((nodes) => nodes.join(' -> '));

  for (let i = 0; i < rawCycles.length; i++) {
    const key = cycleKeys[i];
    const display = `${key} -> ${rawCycles[i][0]}`;
    if (legacySet.has(key)) {
      seenLegacy.add(key);
    } else {
      errors.push(`ESM import cycle detected: ${display}`);
    }
  }

  for (const key of legacySet) {
    const members = key.split(' -> ').map((s) => s.trim()).filter(Boolean);
    const allMembersExist = members.length > 0 && members.every((rel) => graph.has(rel));
    if (allMembersExist && !seenLegacy.has(key)) {
      errors.push(`Stale legacy import cycle ratchet (cycle no longer exists, remove from LEGACY_IMPORT_CYCLES): ${key}`);
    }
  }

  const daemonSet = new Set(DAEMON_ENTRYPOINTS);
  for (const mod of graph.keys()) {
    if (!isLowerLayerModule(mod)) continue;
    const chain = findShortestChain(graph, mod, daemonSet);
    if (chain) {
      errors.push(`Layering violation (lower-layer module imports top-level daemon entrypoint): ${chain.join(' -> ')}`);
    }
  }

  return {
    ok: errors.length === 0,
    moduleCount: graph.size,
    cycles: cycleKeys,
    errors,
  };
}

export function checkMemoryAndRuleBudgets(repoRoot = ROOT_DIR, { botRelDirs = ['bots/starter-bot'] } = {}) {
  const errors = [];

  for (const botRel of botRelDirs) {
    const botDir = path.join(repoRoot, botRel);
    if (!fs.existsSync(botDir)) {
      errors.push(`Missing template bot directory: ${botRel}`);
      continue;
    }

    for (const memName of ['MEMORY.md', 'MEMORY.example.md']) {
      const memPath = path.join(botDir, memName);
      if (!fs.existsSync(memPath)) continue;
      const st = fs.lstatSync(memPath);
      if (st.isSymbolicLink()) {
        errors.push(`${botRel}/${memName} must not be a symlink`);
        continue;
      }
      const len = charCount(fs.readFileSync(memPath, 'utf8'));
      if (len > MEMORY_MAX_CHARS) {
        errors.push(`${botRel}/${memName} exceeds MEMORY_MAX_CHARS (${len} > ${MEMORY_MAX_CHARS})`);
      }
    }

    const rulesDir = path.join(botDir, '.agents', 'rules');
    let rulesDirStat = null;
    try {
      rulesDirStat = fs.lstatSync(rulesDir);
    } catch {
      rulesDirStat = null;
    }
    if (!rulesDirStat) continue;

    if (rulesDirStat.isSymbolicLink() || !rulesDirStat.isDirectory()) {
      errors.push(`${botRel}/.agents/rules must be a real directory (not a symlink)`);
      continue;
    }

    const entries = fs.readdirSync(rulesDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const mdFiles = [];
    let totalChars = 0;

    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const full = path.join(rulesDir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        errors.push(`${botRel}/.agents/rules/${name} must not be a symlink`);
        continue;
      }
      if (!st.isFile() || !name.endsWith('.md')) continue;
      mdFiles.push(name);
      const rawRule = fs.readFileSync(full, 'utf8');
      if (!hasRuleTriggerFrontmatter(rawRule)) {
        errors.push(`${botRel}/.agents/rules/${name} missing YAML frontmatter "trigger: always_on" (required by agy >= 1.6.7)`);
      }
      const len = charCount(stripRuleFrontmatter(rawRule).trim());
      totalChars += len;
      if (len > RULE_MAX_CHARS) {
        errors.push(`${botRel}/.agents/rules/${name} exceeds RULE_MAX_CHARS (${len} > ${RULE_MAX_CHARS})`);
      }
    }

    if (mdFiles.length > MAX_RULES_FILES) {
      errors.push(`${botRel}/.agents/rules file count exceeds MAX_RULES_FILES (${mdFiles.length} > ${MAX_RULES_FILES})`);
    }
    if (totalChars > TOTAL_RULES_MAX_CHARS) {
      errors.push(`${botRel}/.agents/rules total chars exceed TOTAL_RULES_MAX_CHARS (${totalChars} > ${TOTAL_RULES_MAX_CHARS})`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function extractGatePathsFromMarkdown(markdownText) {
  const text = String(markdownText ?? '');
  const found = new Set();

  const normalizeCandidate = (raw) => {
    let cleaned = raw.trim().replace(/^\.\//, '');
    cleaned = cleaned.replace(/#.*$/, '').replace(/[),.;:]+$/, '');
    if (cleaned.startsWith('scripts/') || cleaned.startsWith('test/')) {
      found.add(cleaned);
    }
  };

  for (let m, re = /(`+)([^`]+)\1/g; (m = re.exec(text)); ) {
    const span = m[2];
    const tokenRe = /(?:^|[\s"'(\[])((?:\.\/)?(?:scripts|test)\/[A-Za-z0-9_./*-]+)/g;
    for (let tm; (tm = tokenRe.exec(span)); ) {
      normalizeCandidate(tm[1]);
    }
  }

  for (let m, re = /\[[^\]]*\]\(([^)\s]+)\)/g; (m = re.exec(text)); ) {
    let target = m[1].trim();
    const filePrefixMatch = target.match(/(?:^|\/)((?:scripts|test)\/[A-Za-z0-9_./*-]+?)(?:#.*)?$/);
    if (filePrefixMatch) {
      normalizeCandidate(filePrefixMatch[1]);
    }
  }

  return [...found].sort();
}

function gatePathExists(repoRoot, relPath) {
  if (relPath.includes('<') || relPath.includes('>')) return false;
  if (relPath.endsWith('/')) {
    const dirPath = path.join(repoRoot, relPath);
    try {
      return fs.statSync(dirPath).isDirectory();
    } catch {
      return false;
    }
  }
  if (relPath.includes('*')) {
    const parentRel = path.dirname(relPath);
    const pattern = path.basename(relPath);
    const parentFull = path.join(repoRoot, parentRel);
    try {
      if (!fs.statSync(parentFull).isDirectory()) return false;
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const rx = new RegExp(`^${escaped}$`);
      return fs.readdirSync(parentFull).some((name) => rx.test(name));
    } catch {
      return false;
    }
  }
  const fullPath = path.join(repoRoot, relPath);
  try {
    return fs.statSync(fullPath).isFile();
  } catch {
    return false;
  }
}

export function checkAgentsGatePaths(repoRoot = ROOT_DIR) {
  const errors = [];
  const checkedPaths = [];
  const docTargets = ['AGENTS.md'];

  const distDir = path.join(repoRoot, 'dist');
  const publicAgents = path.join(repoRoot, 'dist', 'public', 'AGENTS.md');
  if (fs.existsSync(publicAgents) || fs.existsSync(distDir)) {
    docTargets.push('dist/public/AGENTS.md');
  }

  for (const docRel of docTargets) {
    const docFull = path.join(repoRoot, docRel);
    if (!fs.existsSync(docFull)) {
      errors.push(`Missing required agent rules file: ${docRel}`);
      continue;
    }
    const content = fs.readFileSync(docFull, 'utf8');
    const refs = extractGatePathsFromMarkdown(content);
    const concreteFileRefs = refs.filter((r) => !r.endsWith('/'));
    if (concreteFileRefs.length === 0) {
      errors.push(`${docRel} must reference at least one executable gate script or test under scripts/ or test/`);
    }
    for (const ref of refs) {
      checkedPaths.push(`${docRel}:${ref}`);
      if (!gatePathExists(repoRoot, ref)) {
        errors.push(`${docRel} references missing gate path: ${ref}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedPaths,
    errors,
  };
}

export function checkShareableBuild(repoRoot = ROOT_DIR) {
  const buildScript = path.join(repoRoot, 'dist', 'build_shareable.py');
  if (!fs.existsSync(buildScript)) {
    return { ok: true, skipped: true, errors: [] };
  }

  const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-shareable-guard-'));
  const outDir = path.join(tempParent, 'wechat-clawbot');
  try {
    const res = spawnSync('python3', [buildScript, '--source', repoRoot, '--out', outDir], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (res.error) {
      return {
        ok: false,
        skipped: false,
        errors: [`Shareable build failed to execute: ${res.error.message}`],
      };
    }
    if (res.status !== 0) {
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      const tail = combined.split('\n').slice(-12).join('\n');
      return {
        ok: false,
        skipped: false,
        errors: [`Shareable build leak/integrity check failed (exit ${res.status}):\n${tail}`],
      };
    }
    return { ok: true, skipped: false, errors: [] };
  } finally {
    fs.rmSync(tempParent, { recursive: true, force: true });
  }
}

export function runAllGuards(repoRoot = ROOT_DIR) {
  const importDag = checkImportDag(repoRoot);
  const budgets = checkMemoryAndRuleBudgets(repoRoot);
  const agentsPaths = checkAgentsGatePaths(repoRoot);
  const shareableBuild = checkShareableBuild(repoRoot);

  const errors = [
    ...importDag.errors,
    ...budgets.errors,
    ...agentsPaths.errors,
    ...shareableBuild.errors,
  ];

  return {
    ok: errors.length === 0,
    gates: {
      importDag,
      budgets,
      agentsPaths,
      shareableBuild,
    },
    errors,
  };
}

const isCliEntry = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  const result = runAllGuards(ROOT_DIR);
  if (!result.ok) {
    for (const err of result.errors) {
      process.stderr.write(`Guard check failed: ${err}\n`);
    }
    process.exit(1);
  }
  process.stdout.write(
    `Structural guards passed (${result.gates.importDag.moduleCount} core modules, ${result.gates.agentsPaths.checkedPaths.length} doc gate refs).\n`
  );
}
