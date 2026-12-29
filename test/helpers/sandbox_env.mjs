import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let cachedScratchBase = null;

function canExecuteFromDir(baseDir) {
  let probeDir = null;
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    probeDir = fs.mkdtempSync(path.join(baseDir, 'clawbot-exec-probe-'));
    const probePath = path.join(probeDir, 'probe');
    fs.writeFileSync(probePath, '#!/bin/sh\nexit 0\n', 'utf8');
    fs.chmodSync(probePath, 0o755);
    execFileSync(probePath, [], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    if (probeDir) {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
  }
}

function resolveScratchBase() {
  if (cachedScratchBase) return cachedScratchBase;
  const candidates = [
    os.tmpdir(),
    path.join(os.homedir(), '.cache'),
    REPO_ROOT,
  ];
  for (const candidate of candidates) {
    if (canExecuteFromDir(candidate)) {
      cachedScratchBase = candidate;
      return cachedScratchBase;
    }
  }
  throw new Error('No executable scratch directory available for test binaries');
}

const STRIPPED_AMBIENT_ENV_KEYS = new Set([
  'PATH',
  'CLAWBOT_CODEX_EXE',
  'CLAWBOT_CODEX_HOME',
  'CLAWBOT_CLAUDE_EXE',
  'CLAWBOT_GEMINI_EXE',
  'CLAWBOT_AGY_EXE',
  'BOT_CONFIG_PATH',
]);

export function buildEnvWithBin(binDir, extra = {}) {
  const base = {};
  const existingPath = process.env.PATH || '';
  for (const [k, v] of Object.entries(process.env)) {
    if (!STRIPPED_AMBIENT_ENV_KEYS.has(k)) base[k] = v;
  }
  base.PATH = existingPath ? `${binDir}:${existingPath}` : binDir;
  return { ...base, ...extra };
}

export function createSandboxEnv({ botName = 'starter-bot' } = {}) {
  const originalCwd = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(resolveScratchBase(), 'clawbot-test-'));
  const botDir = path.join(tmpDir, 'bots', botName);
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(botDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  function createFakeBinary(name, jsBody) {
    const implPath = path.join(binDir, `${name}-impl.mjs`);
    fs.writeFileSync(implPath, jsBody, 'utf8');
    const binPath = path.join(binDir, name);
    const quotedNode = `'${process.execPath.replace(/'/g, `'\\''`)}'`;
    const quotedImpl = `'${implPath.replace(/'/g, `'\\''`)}'`;
    fs.writeFileSync(binPath, `#!/bin/sh\nexec ${quotedNode} ${quotedImpl} "$@"\n`, 'utf8');
    fs.chmodSync(binPath, 0o755);
    return binPath;
  }

  async function cleanup() {
    const cwdNow = path.resolve(process.cwd());
    const tmpResolved = path.resolve(tmpDir);
    if (cwdNow === tmpResolved || cwdNow.startsWith(`${tmpResolved}${path.sep}`)) {
      process.chdir(originalCwd);
    }
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }

  return {
    tmpDir,
    botDir,
    binDir,
    cleanup,
    createFakeBinary,
    env: (extra = {}) => buildEnvWithBin(binDir, { HOME: tmpDir, ...extra }),
  };
}
