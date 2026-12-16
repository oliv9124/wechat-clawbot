import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_DIR = path.resolve(MODULE_DIR, '..');
const DEFAULT_STARTER_DIR = path.join(DEFAULT_REPO_DIR, 'bots', 'starter-bot');

export const MAX_CREDENTIAL_READ_BYTES = 65536;

export const CREDENTIAL_SPECS = Object.freeze({
  agy: Object.freeze({
    id: 'agy',
    label: 'Antigravity CLI',
    binary: 'agy',
    primary: '.gemini/antigravity-cli/antigravity-oauth-token',
    companions: Object.freeze(['.gemini/antigravity-cli/settings.json']),
    processMatchers: Object.freeze(['agy', 'language_server']),
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex CLI',
    binary: 'codex',
    primary: '.codex/auth.json',
    companions: Object.freeze(['.codex/config.toml']),
    processMatchers: Object.freeze(['codex']),
  }),
});

const BOT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const BRAIN_ID_PATTERN = /^[a-z0-9_-]+$/;
const VALID_ROLES = new Set(['admin', 'user']);
const DOWNLOAD_SUBDIRS = Object.freeze(['bilibili', 'douyin', 'xiaohongshu', 'wechat']);
const TEMPLATE_COPIES = Object.freeze([
  ['MEMORY.example.md', 'MEMORY.md', 0o644],
  ['tasks.example.js', 'tasks.js', 0o644],
  ['topics.example.json', 'topics.json', 0o644],
  ['ecosystem.config.cjs', 'ecosystem.config.cjs', 0o644],
  ['start.sh', 'start.sh', 0o755],
]);

function createDomainError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function parsePasswdMap(passwdPath = '/etc/passwd') {
  const users = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(passwdPath, 'utf8');
  } catch {
    return users;
  }
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(':');
    if (parts.length < 7) continue;
    const uid = Number(parts[2]);
    const gid = Number(parts[3]);
    if (!Number.isInteger(uid) || !Number.isInteger(gid)) continue;
    users.set(parts[0], {
      username: parts[0],
      uid,
      gid,
      home: parts[5] || '',
    });
  }
  return users;
}

function createPasswdLookup() {
  let cached = null;
  return (username) => {
    if (!cached) cached = parsePasswdMap();
    return cached.get(username) || null;
  };
}

export function resolveAdminPaths(overrides = {}) {
  const hasCustomRepo = Boolean(
    overrides.repoDir
      || overrides.botsDir
      || process.env.CLAWBOT_REPO_DIR
      || process.env.CLAWBOT_BOTS_DIR,
  );
  const repoDir = path.resolve(overrides.repoDir || process.env.CLAWBOT_REPO_DIR || DEFAULT_REPO_DIR);
  const botsDir = path.resolve(overrides.botsDir || process.env.CLAWBOT_BOTS_DIR || path.join(repoDir, 'bots'));
  const uid = overrides.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 1000);

  let alertConfigPath;
  if (overrides.alertConfigPath || process.env.CLAWBOT_ALERT_CONFIG) {
    alertConfigPath = path.resolve(overrides.alertConfigPath || process.env.CLAWBOT_ALERT_CONFIG);
  } else if (hasCustomRepo) {
    alertConfigPath = path.join(repoDir, 'alert.json');
  } else if (fs.existsSync('/etc/clawbot/alert.json') || (uid === 0 && fs.existsSync('/etc/clawbot'))) {
    alertConfigPath = '/etc/clawbot/alert.json';
  } else {
    alertConfigPath = path.join(repoDir, 'alert.json');
  }

  const rootHome = path.resolve(
    overrides.rootHome
      || process.env.CLAWBOT_ROOT_HOME
      || (hasCustomRepo ? path.join(repoDir, '.root-home') : '/root'),
  );
  const homeBaseDir = path.resolve(
    overrides.homeBaseDir
      || process.env.CLAWBOT_HOMEBASE
      || (hasCustomRepo ? path.join(repoDir, '.sandbox-homes') : '/var/lib/clawbot/home'),
  );
  const systemHomeDir = path.resolve(
    overrides.systemHomeDir
      || process.env.CLAWBOT_SYSTEM_HOME
      || (hasCustomRepo ? path.join(repoDir, '.system-homes') : '/home'),
  );
  const systemdDir = path.resolve(
    overrides.systemdDir
      || process.env.CLAWBOT_SYSTEMD_DIR
      || (hasCustomRepo ? path.join(repoDir, '.systemd') : '/etc/systemd/system'),
  );
  const isContainer = Boolean(
    overrides.isContainer
      ?? (process.env.CLAWBOT_CONTAINER === '1' || (!hasCustomRepo && fs.existsSync('/.dockerenv'))),
  );
  const allowSharedUid = Boolean(
    overrides.allowSharedUid ?? (process.env.CLAWBOT_ALLOW_SHARED_UID === '1'),
  );

  return {
    repoDir,
    botsDir,
    alertConfigPath,
    rootHome,
    homeBaseDir,
    systemHomeDir,
    systemdDir,
    uid,
    isContainer,
    allowSharedUid,
    envPath: overrides.envPath ?? process.env.PATH ?? '',
    nodeVersion: overrides.nodeVersion ?? process.versions.node,
    userLookup: overrides.userLookup ?? createPasswdLookup(),
    procScanner: overrides.procScanner ?? null,
  };
}

function readJsonOrNull(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(raw);
}

function formatModeOctal(mode) {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

function writeFileAtomic(targetPath, content, { mode = 0o600, uid = null, gid = null, dirMode = 0o755 } = {}) {
  const parentDir = path.dirname(targetPath);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true, mode: dirMode });
    try {
      fs.chmodSync(parentDir, dirMode);
    } catch {}
  }
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, content);
    fs.chmodSync(tmpPath, mode);
    if (uid !== null && gid !== null) {
      fs.chownSync(tmpPath, uid, gid);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function writeJsonAtomicWithPerms(targetPath, value, options = {}) {
  writeFileAtomic(targetPath, `${JSON.stringify(value, null, 2)}\n`, options);
}

function validateBotName(name) {
  if (typeof name !== 'string' || !BOT_NAME_PATTERN.test(name)) {
    throw createDomainError(
      'INVALID_BOT_NAME',
      `Invalid bot name "${String(name ?? '')}". Use only ASCII letters, digits, hyphens, and underscores.`,
    );
  }
  return name;
}

function normalizeBrainId(brainId, errorCode = 'INVALID_BRAIN') {
  const normalized = String(brainId ?? '').trim().toLowerCase();
  if (!BRAIN_ID_PATTERN.test(normalized)) {
    throw createDomainError(errorCode, `Invalid brain identifier "${String(brainId ?? '')}".`);
  }
  return normalized;
}

function normalizeAllowBrains(allowBrains) {
  const rawItems = Array.isArray(allowBrains)
    ? allowBrains
    : String(allowBrains ?? '').split(',');
  const normalized = [];
  for (const item of rawItems) {
    const trimmed = String(item ?? '').trim().toLowerCase();
    if (!trimmed) continue;
    if (!BRAIN_ID_PATTERN.test(trimmed)) {
      throw createDomainError('INVALID_ALLOW_BRAINS', `Invalid brain "${trimmed}" in allowed brains list.`);
    }
    if (!normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  if (normalized.length === 0) {
    throw createDomainError('INVALID_ALLOW_BRAINS', 'allowed_brains must contain at least one brain ID.');
  }
  return normalized;
}

function resolveCredentialBrains(brain = 'agy') {
  const normalized = String(brain ?? 'agy').trim().toLowerCase();
  if (normalized === 'all') {
    return Object.keys(CREDENTIAL_SPECS);
  }
  if (!CREDENTIAL_SPECS[normalized]) {
    throw createDomainError(
      'INVALID_BRAIN',
      `Unsupported credential brain "${normalized}". Expected one of: ${Object.keys(CREDENTIAL_SPECS).join(', ')}, all.`,
    );
  }
  return [normalized];
}

function resolveTemplateSource(botsDir, fileName) {
  const localCandidate = path.join(botsDir, 'starter-bot', fileName);
  if (fs.existsSync(localCandidate)) return localCandidate;
  const fallbackCandidate = path.join(DEFAULT_STARTER_DIR, fileName);
  if (fs.existsSync(fallbackCandidate)) return fallbackCandidate;
  return null;
}

function listConfiguredBotNames(botsDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(botsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && fs.existsSync(path.join(botsDir, entry.name, 'config.json')))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function defaultAllowedBrainsForRole(role, defaultBrain) {
  if (role === 'user') return [defaultBrain];
  return defaultBrain === 'agy' ? ['agy', 'codex'] : [defaultBrain];
}

export function enforceBotConfigPermissions({ botDir, configPath, name, role, uid, userLookup }) {
  if (role === 'user') {
    const sandboxUser = uid === 0 ? userLookup(`clawbot-${name}`) : null;
    if (sandboxUser) {
      fs.chownSync(botDir, 0, sandboxUser.gid);
      fs.chmodSync(botDir, 0o1770);
      fs.chownSync(configPath, 0, sandboxUser.gid);
      fs.chmodSync(configPath, 0o640);
      return;
    }
    fs.chmodSync(configPath, 0o640);
    return;
  }
  if (uid === 0) {
    fs.chownSync(botDir, 0, 0);
    fs.chownSync(configPath, 0, 0);
  }
  fs.chmodSync(botDir, 0o700);
  fs.chmodSync(configPath, 0o600);
}

export function addBot(options = {}) {
  const {
    name: rawName,
    port: rawPort,
    role: rawRole,
    defaultBrain: rawDefaultBrain,
    allowBrains: rawAllowBrains,
    ...pathOverrides
  } = options;

  const name = validateBotName(rawName);
  if (rawRole !== undefined && rawRole !== null && !VALID_ROLES.has(rawRole)) {
    throw createDomainError('INVALID_ROLE', `Invalid role "${String(rawRole)}". Expected "admin" or "user".`);
  }

  const explicitDefaultBrain = rawDefaultBrain !== undefined && rawDefaultBrain !== null
    ? normalizeBrainId(rawDefaultBrain, 'INVALID_DEFAULT_BRAIN')
    : null;
  const explicitAllowBrains = rawAllowBrains !== undefined && rawAllowBrains !== null
    ? normalizeAllowBrains(rawAllowBrains)
    : null;

  const paths = resolveAdminPaths(pathOverrides);
  const botDir = path.join(paths.botsDir, name);
  const configPath = path.join(botDir, 'config.json');
  const existingCfg = readJsonOrNull(configPath);
  const alertCfg = readJsonOrNull(paths.alertConfigPath);
  const otherBotNames = listConfiguredBotNames(paths.botsDir).filter((botName) => botName !== name);

  let effectiveRole;
  if (rawRole) {
    effectiveRole = rawRole;
  } else if (existingCfg && VALID_ROLES.has(existingCfg.role)) {
    effectiveRole = existingCfg.role;
  } else if (alertCfg?.owner_bot === name) {
    effectiveRole = 'admin';
  } else if (otherBotNames.length === 0 && !alertCfg?.owner_bot) {
    effectiveRole = 'admin';
  } else {
    effectiveRole = 'user';
  }

  const effectiveDefaultBrain = explicitDefaultBrain
    || (typeof existingCfg?.default_brain === 'string' && existingCfg.default_brain
      ? normalizeBrainId(existingCfg.default_brain, 'INVALID_DEFAULT_BRAIN')
      : 'agy');

  let effectiveAllowedBrains;
  if (explicitAllowBrains) {
    effectiveAllowedBrains = explicitAllowBrains;
  } else if (
    existingCfg
    && Array.isArray(existingCfg.allowed_brains)
    && existingCfg.allowed_brains.length > 0
    && (!rawRole || rawRole === existingCfg.role)
    && !explicitDefaultBrain
  ) {
    effectiveAllowedBrains = normalizeAllowBrains(existingCfg.allowed_brains);
  } else {
    effectiveAllowedBrains = defaultAllowedBrainsForRole(effectiveRole, effectiveDefaultBrain);
  }

  const usedPorts = otherBotNames
    .map((botName) => {
      const cfg = readJsonOrNull(path.join(paths.botsDir, botName, 'config.json'));
      return Number(cfg?.port) || 0;
    })
    .filter((p) => p > 0);

  let effectivePort;
  const hasExplicitPort = rawPort !== undefined && rawPort !== null && rawPort !== '';
  if (existingCfg && Number.isInteger(Number(existingCfg.port)) && Number(existingCfg.port) > 0 && !hasExplicitPort) {
    effectivePort = Number(existingCfg.port);
  } else if (hasExplicitPort) {
    const parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw createDomainError('INVALID_PORT', `Invalid port "${String(rawPort)}". Expected integer 1..65535.`);
    }
    if (usedPorts.includes(parsedPort)) {
      throw createDomainError('PORT_IN_USE', `Port ${parsedPort} is already assigned to another bot.`);
    }
    effectivePort = parsedPort;
  } else {
    effectivePort = usedPorts.length > 0 ? Math.max(...usedPorts) + 1 : 18888;
  }

  fs.mkdirSync(path.join(botDir, 'data', 'memory', 'topics'), { recursive: true });
  for (const sub of DOWNLOAD_SUBDIRS) {
    fs.mkdirSync(path.join(botDir, 'data', 'downloads', sub), { recursive: true });
  }

  for (const [srcName, dstName, fileMode] of TEMPLATE_COPIES) {
    const dstPath = path.join(botDir, dstName);
    if (fs.existsSync(dstPath)) continue;
    const srcPath = resolveTemplateSource(paths.botsDir, srcName);
    if (!srcPath) continue;
    fs.copyFileSync(srcPath, dstPath);
    fs.chmodSync(dstPath, fileMode);
  }

  const exampleConfigPath = resolveTemplateSource(paths.botsDir, 'config.example.json');
  const templateCfg = exampleConfigPath ? readJsonOrNull(exampleConfigPath) : {
    port: 18888,
    webhook_url: 'http://127.0.0.1:18888/webhook/wechat',
    webhook_key: '',
    base_url: 'https://ilinkai.weixin.qq.com',
    bot_token: '',
    authorized_user_id: '',
    user_nickname: '主人',
    bot_name: '小助理',
    forbidden_persona: '',
  };

  const preserveWebhookUrl = existingCfg?.webhook_url && Number(existingCfg?.port) === effectivePort;
  const nextConfig = {
    ...templateCfg,
    ...(existingCfg || {}),
    port: effectivePort,
    webhook_url: preserveWebhookUrl
      ? existingCfg.webhook_url
      : `http://127.0.0.1:${effectivePort}/webhook/wechat`,
    webhook_key: existingCfg?.webhook_key || crypto.randomBytes(24).toString('hex'),
    role: effectiveRole,
    default_brain: effectiveDefaultBrain,
    allowed_brains: effectiveAllowedBrains,
  };

  const initialMode = effectiveRole === 'admin' ? 0o600 : 0o640;
  writeJsonAtomicWithPerms(configPath, nextConfig, { mode: initialMode });
  enforceBotConfigPermissions({
    botDir,
    configPath,
    name,
    role: effectiveRole,
    uid: paths.uid,
    userLookup: paths.userLookup,
  });

  if (effectiveRole === 'admin' && !alertCfg?.owner_bot) {
    const mergedAlert = {
      dedupe_hours: 6,
      ...(alertCfg || {}),
      owner_bot: name,
    };
    writeJsonAtomicWithPerms(paths.alertConfigPath, mergedAlert, {
      mode: 0o600,
      dirMode: 0o700,
    });
  }

  const finalAlert = readJsonOrNull(paths.alertConfigPath);
  const ownerBot = finalAlert?.owner_bot || null;
  const configMode = formatModeOctal(fs.statSync(configPath).mode);
  const botDirMode = formatModeOctal(fs.statSync(botDir).mode);

  return {
    created: !existingCfg,
    name,
    botDir,
    configPath,
    port: effectivePort,
    role: effectiveRole,
    isOwnerBot: ownerBot === name,
    ownerBot,
    defaultBrain: effectiveDefaultBrain,
    allowedBrains: effectiveAllowedBrains,
    configMode,
    botDirMode,
  };
}

function parseSliceLimits(limitsPath) {
  let raw;
  try {
    raw = fs.readFileSync(limitsPath, 'utf8');
  } catch {
    return null;
  }
  const kv = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    kv[trimmed.slice(0, eqIndex).trim()] = trimmed.slice(eqIndex + 1).trim();
  }
  const memory = kv.MemoryMax || kv.MemoryLimit || kv.MemoryHigh || null;
  const cpu = kv.CPUQuota || null;
  const tasks = kv.TasksMax || null;
  if (!memory && !cpu && !tasks) return null;
  return { memory, cpu, tasks };
}

function hasSubdirectories(dirPath) {
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((entry) => entry.isDirectory() || entry.isSymbolicLink());
}

function isPm2AliveInHome(homeDir) {
  const pidFile = path.join(homeDir, '.pm2', 'pm2.pid');
  let pidText = '';
  try {
    pidText = fs.readFileSync(pidFile, 'utf8').trim();
  } catch {
    return false;
  }
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function detectBotIsolationMode(paths, name, role, sliceLimits) {
  if (paths.isContainer) return 'docker';
  const rootDropIn = path.join(paths.systemdDir, `clawbot-routine@${name}.service.d`, '10-root.conf');
  if (fs.existsSync(rootDropIn)) return 'admin-override';

  const wantedUnit = path.join(paths.systemdDir, 'multi-user.target.wants', `clawbot-routine@${name}.service`);
  const templateUnit = path.join(paths.systemdDir, 'clawbot-routine@.service');
  const hasBotSandboxHome = fs.existsSync(path.join(paths.homeBaseDir, name))
    || fs.existsSync(path.join(paths.systemHomeDir, `clawbot-${name}`));

  if (fs.existsSync(wantedUnit) || sliceLimits !== null) {
    return role === 'admin' ? 'admin-override' : 'systemd-sandbox';
  }
  if (role === 'user' && hasBotSandboxHome) {
    return 'systemd-sandbox';
  }
  if (role === 'admin' && (fs.existsSync(templateUnit) || hasSubdirectories(paths.homeBaseDir))) {
    return 'admin-override';
  }
  if (isPm2AliveInHome(paths.rootHome)) {
    return 'pm2';
  }
  return 'standalone';
}

function resolveBotRoleAndBrains(name, cfg, ownerBot) {
  const role = VALID_ROLES.has(cfg.role)
    ? cfg.role
    : (ownerBot && name === ownerBot ? 'admin' : 'user');
  const defaultBrain = typeof cfg.default_brain === 'string' && cfg.default_brain
    ? cfg.default_brain
    : 'agy';
  let allowedBrains;
  if (Array.isArray(cfg.allowed_brains) && cfg.allowed_brains.length > 0) {
    allowedBrains = cfg.allowed_brains.map((b) => String(b).trim().toLowerCase()).filter(Boolean);
  } else if (role === 'admin') {
    allowedBrains = defaultAllowedBrainsForRole('admin', defaultBrain);
  } else if (cfg.codex_brain && defaultBrain !== 'codex') {
    allowedBrains = [defaultBrain, 'codex'];
  } else {
    allowedBrains = [defaultBrain];
  }
  return { role, defaultBrain, allowedBrains };
}

export function getStatus(pathOverrides = {}) {
  const paths = resolveAdminPaths(pathOverrides);
  const alertCfg = readJsonOrNull(paths.alertConfigPath);
  const ownerBot = alertCfg?.owner_bot || null;
  const names = listConfiguredBotNames(paths.botsDir).sort((a, b) => {
    if (a === ownerBot) return -1;
    if (b === ownerBot) return 1;
    return a.localeCompare(b);
  });

  const bots = names.map((name) => {
    const botDir = path.join(paths.botsDir, name);
    const configPath = path.join(botDir, 'config.json');
    const cfg = readJsonOrNull(configPath) || {};
    const stat = fs.statSync(configPath);
    const dirStat = fs.statSync(botDir);
    const { role, defaultBrain, allowedBrains } = resolveBotRoleAndBrains(name, cfg, ownerBot);
    const limitsPath = path.join(paths.systemdDir, `clawbot-${name}.slice.d`, '10-limits.conf');
    const sliceLimits = parseSliceLimits(limitsPath);
    const isolationMode = detectBotIsolationMode(paths, name, role, sliceLimits);

    return {
      name,
      port: Number(cfg.port) || null,
      role,
      isOwnerBot: ownerBot === name,
      defaultBrain,
      allowedBrains,
      isolationMode,
      sliceLimits,
      configMode: formatModeOctal(stat.mode),
      configUid: stat.uid,
      botDirMode: formatModeOctal(dirStat.mode),
    };
  });

  const managerUnitPath = path.join(paths.systemdDir, 'clawbot-manager.service');
  return {
    repoDir: paths.repoDir,
    botsDir: paths.botsDir,
    alertConfigPath: paths.alertConfigPath,
    ownerBot,
    managerConfigured: fs.existsSync(managerUnitPath),
    bots,
  };
}

function findExecutableOnPath(binaryName, searchDirs) {
  for (const dir of searchDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  return null;
}

export function runDoctor(pathOverrides = {}) {
  const paths = resolveAdminPaths(pathOverrides);
  const status = getStatus(paths);
  const checks = [];

  const majorVersion = Number(String(paths.nodeVersion).split('.')[0]);
  checks.push({
    id: 'node_version',
    status: majorVersion >= 20 ? 'ok' : 'error',
    summary: `Node.js v${paths.nodeVersion}`,
    detail: majorVersion >= 20 ? 'Meets >= 20 requirement' : 'Node.js 20 or newer is required',
  });

  const searchDirs = [
    ...String(paths.envPath).split(path.delimiter).filter(Boolean),
    path.join(paths.rootHome, '.gemini', 'antigravity-cli', 'bin'),
    path.join(paths.rootHome, '.local', 'bin'),
  ];

  const gitBinary = findExecutableOnPath('git', searchDirs);
  checks.push({
    id: 'git',
    status: gitBinary ? 'ok' : 'warn',
    summary: gitBinary ? `git found at ${gitBinary}` : 'git not found on PATH',
    detail: gitBinary ? 'Memory version history enabled' : 'Memory version history requires git',
  });

  const requiredBrains = new Set();
  const referencedBrains = new Set();
  for (const bot of status.bots) {
    requiredBrains.add(bot.defaultBrain);
    referencedBrains.add(bot.defaultBrain);
    for (const b of bot.allowedBrains) referencedBrains.add(b);
  }
  if (referencedBrains.size === 0) {
    referencedBrains.add('agy');
    referencedBrains.add('codex');
  }

  const foundBrains = {};
  const missingDefaultBrains = [];
  for (const brainId of referencedBrains) {
    const binary = CREDENTIAL_SPECS[brainId]?.binary || brainId;
    const resolved = findExecutableOnPath(binary, searchDirs);
    foundBrains[brainId] = resolved;
    if (!resolved && requiredBrains.has(brainId)) {
      missingDefaultBrains.push(brainId);
    }
  }
  checks.push({
    id: 'brain_binaries',
    status: missingDefaultBrains.length > 0 ? 'warn' : 'ok',
    summary: missingDefaultBrains.length > 0
      ? `Missing default brain binary: ${missingDefaultBrains.join(', ')}`
      : `Checked brain binaries (${[...referencedBrains].join(', ')})`,
    detail: foundBrains,
  });

  if (status.ownerBot) {
    const ownerEntry = status.bots.find((b) => b.name === status.ownerBot);
    if (!ownerEntry) {
      checks.push({
        id: 'owner_bot',
        status: 'error',
        summary: `owner_bot "${status.ownerBot}" does not match any configured bot`,
        detail: status.alertConfigPath,
      });
    } else if (ownerEntry.role !== 'admin') {
      checks.push({
        id: 'owner_bot',
        status: 'error',
        summary: `owner_bot "${status.ownerBot}" has role "${ownerEntry.role}" instead of "admin"`,
        detail: status.alertConfigPath,
      });
    } else {
      checks.push({
        id: 'owner_bot',
        status: 'ok',
        summary: `owner_bot bound to admin bot "${status.ownerBot}"`,
        detail: status.alertConfigPath,
      });
    }
  } else {
    const hasAdmin = status.bots.some((b) => b.role === 'admin');
    checks.push({
      id: 'owner_bot',
      status: hasAdmin && status.bots.length > 1 ? 'warn' : 'ok',
      summary: status.bots.length === 0 ? 'No bots configured yet' : 'No owner_bot set in alert config',
      detail: status.alertConfigPath,
    });
  }

  const unsafeConfigs = [];
  for (const bot of status.bots) {
    const modeNum = Number.parseInt(bot.configMode, 8);
    const hasWorldAccess = (modeNum & 0o007) !== 0;
    const hasGroupWrite = (modeNum & 0o020) !== 0;
    const adminHasGroupAccess = bot.role === 'admin' && (modeNum & 0o077) !== 0;
    if (hasWorldAccess || hasGroupWrite || adminHasGroupAccess) {
      unsafeConfigs.push(`${bot.name}(${bot.configMode})`);
    }
  }
  checks.push({
    id: 'config_permissions',
    status: unsafeConfigs.length > 0 ? 'error' : 'ok',
    summary: unsafeConfigs.length > 0
      ? `Unsafe config.json permissions: ${unsafeConfigs.join(', ')}`
      : 'All bot config.json permissions are locked down',
    detail: unsafeConfigs,
  });

  if (paths.isContainer) {
    const roles = new Set(status.bots.map((b) => b.role));
    const uids = new Set(status.bots.map((b) => b.configUid));
    const sharesSingleUid = status.bots.length > 1 && uids.size <= 1;
    const hasMixedRoles = roles.has('admin') && roles.has('user');
    if (sharesSingleUid && hasMixedRoles && !paths.allowSharedUid) {
      checks.push({
        id: 'container_isolation',
        status: 'error',
        summary: 'Multiple bots with mixed admin/user roles share one UID inside a container',
        detail: 'Run one container per bot, or set CLAWBOT_ALLOW_SHARED_UID=1 to acknowledge shared credentials and memory.',
      });
    } else if (sharesSingleUid && !paths.allowSharedUid) {
      checks.push({
        id: 'container_isolation',
        status: 'warn',
        summary: 'Multiple user bots share one container UID',
        detail: 'One container per bot is recommended for credential and chat isolation.',
      });
    } else {
      checks.push({
        id: 'container_isolation',
        status: 'ok',
        summary: 'Container bot UID isolation check passed',
        detail: null,
      });
    }
  }

  return {
    ok: checks.every((check) => check.status !== 'error'),
    checks,
    bots: status.bots,
    ownerBot: status.ownerBot,
  };
}

export function inspectCredentialFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return {
        present: false,
        path: filePath,
        size: 0,
        bytesRead: 0,
        truncated: false,
        modeOctal: null,
        mtimeMs: null,
        fingerprint: null,
      };
    }
    throw err;
  }

  if (!stat.isFile()) {
    return {
      present: false,
      path: filePath,
      size: 0,
      bytesRead: 0,
      truncated: false,
      modeOctal: null,
      mtimeMs: null,
      fingerprint: null,
    };
  }

  const toRead = Math.min(stat.size, MAX_CREDENTIAL_READ_BYTES);
  const buffer = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  const fd = fs.openSync(filePath, 'r');
  try {
    if (toRead > 0) {
      bytesRead = fs.readSync(fd, buffer, 0, toRead, 0);
    }
  } finally {
    fs.closeSync(fd);
  }

  const fingerprint = bytesRead > 0
    ? crypto.createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex').slice(0, 12)
    : 'empty';

  return {
    present: true,
    path: filePath,
    size: stat.size,
    bytesRead,
    truncated: stat.size > MAX_CREDENTIAL_READ_BYTES,
    modeOctal: formatModeOctal(stat.mode),
    mtimeMs: Math.trunc(stat.mtimeMs),
    fingerprint,
  };
}

function listRawHomeCandidates(paths) {
  const candidates = [];
  if (fs.existsSync(paths.rootHome)) {
    candidates.push({
      kind: 'root',
      bot: null,
      source: 'rootHome',
      path: paths.rootHome,
    });
  }

  let homeBaseEntries = [];
  try {
    homeBaseEntries = fs.readdirSync(paths.homeBaseDir, { withFileTypes: true });
  } catch {}
  for (const entry of homeBaseEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    candidates.push({
      kind: 'sandbox-home',
      bot: entry.name,
      source: 'homeBaseDir',
      path: path.join(paths.homeBaseDir, entry.name),
    });
  }

  let systemEntries = [];
  try {
    systemEntries = fs.readdirSync(paths.systemHomeDir, { withFileTypes: true });
  } catch {}
  for (const entry of systemEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith('clawbot-')) continue;
    const botName = entry.name.slice('clawbot-'.length);
    if (!botName) continue;
    candidates.push({
      kind: 'system-home',
      bot: botName,
      source: 'systemHomeDir',
      path: path.join(paths.systemHomeDir, entry.name),
    });
  }

  return candidates;
}

export function discoverHomes(pathOverrides = {}) {
  const paths = resolveAdminPaths(pathOverrides);
  const byRealpath = new Map();

  for (const candidate of listRawHomeCandidates(paths)) {
    let realpath;
    try {
      const st = fs.statSync(candidate.path);
      if (!st.isDirectory()) continue;
      realpath = fs.realpathSync(candidate.path);
    } catch {
      continue;
    }

    const existing = byRealpath.get(realpath);
    if (existing) {
      if (!existing.bot && candidate.bot) {
        existing.bot = candidate.bot;
      }
      if (!existing.paths.includes(candidate.path)) {
        existing.paths.push(candidate.path);
      }
      if (!existing.sources.includes(candidate.source)) {
        existing.sources.push(candidate.source);
      }
      continue;
    }

    byRealpath.set(realpath, {
      kind: candidate.kind,
      bot: candidate.bot,
      path: candidate.path,
      realpath,
      paths: [candidate.path],
      sources: [candidate.source],
    });
  }

  return [...byRealpath.values()];
}

export function listAuth(pathOverrides = {}) {
  const paths = resolveAdminPaths(pathOverrides);
  const homes = discoverHomes(paths).map((home) => {
    const slots = {};
    for (const [brainId, spec] of Object.entries(CREDENTIAL_SPECS)) {
      slots[brainId] = {
        primary: inspectCredentialFile(path.join(home.realpath, spec.primary)),
        companions: spec.companions.map((rel) => inspectCredentialFile(path.join(home.realpath, rel))),
      };
    }
    return {
      ...home,
      slots,
    };
  });

  const presentByBrain = {};
  for (const brainId of Object.keys(CREDENTIAL_SPECS)) {
    presentByBrain[brainId] = homes.filter((h) => h.slots[brainId]?.primary?.present).length;
  }

  return {
    homes,
    summary: {
      totalHomes: homes.length,
      presentByBrain,
    },
  };
}

function ensureOwnedDir(dirPath, ownerUser, mode = 0o700) {
  fs.mkdirSync(dirPath, { recursive: true, mode });
  fs.chmodSync(dirPath, mode);
  if (ownerUser) {
    fs.chownSync(dirPath, ownerUser.uid, ownerUser.gid);
  }
}

function copyCredentialToHome({ sourceHome, targetHome, spec, ownerUser }) {
  const sourcePrimaryPath = path.join(sourceHome, spec.primary);
  if (!fs.existsSync(sourcePrimaryPath)) {
    throw createDomainError(
      'SOURCE_CREDENTIAL_MISSING',
      `Source credential not found for "${spec.id}" at ${sourcePrimaryPath}`,
    );
  }

  const copiedFiles = [];
  const relativeFiles = [
    spec.primary,
    ...spec.companions.filter((rel) => fs.existsSync(path.join(sourceHome, rel))),
  ];

  for (const rel of relativeFiles) {
    const src = path.join(sourceHome, rel);
    const dst = path.join(targetHome, rel);
    const relParts = rel.split('/');
    let walkDir = targetHome;
    ensureOwnedDir(walkDir, ownerUser, 0o700);
    for (let i = 0; i < relParts.length - 1; i += 1) {
      walkDir = path.join(walkDir, relParts[i]);
      ensureOwnedDir(walkDir, ownerUser, 0o700);
    }
    const content = fs.readFileSync(src);
    writeFileAtomic(dst, content, {
      mode: 0o600,
      uid: ownerUser ? ownerUser.uid : null,
      gid: ownerUser ? ownerUser.gid : null,
      dirMode: 0o700,
    });
    copiedFiles.push(inspectCredentialFile(dst));
  }

  return copiedFiles;
}

export function syncAuth(options = {}) {
  const {
    brain = 'agy',
    bot: targetBotName,
    all = false,
    fromHome,
    forceAllRoles = false,
    ...pathOverrides
  } = options;

  if (!all && !targetBotName) {
    throw createDomainError('INVALID_TARGET', 'Specify either --bot <name> or --all for auth sync.');
  }
  if (targetBotName) validateBotName(targetBotName);

  const brainIds = resolveCredentialBrains(brain);
  const paths = resolveAdminPaths(pathOverrides);
  const sourceHome = path.resolve(fromHome || paths.rootHome);
  let sourceRealpath = sourceHome;
  try {
    sourceRealpath = fs.realpathSync(sourceHome);
  } catch {}

  const status = getStatus(paths);
  const botMetaByName = new Map(status.bots.map((b) => [b.name, b]));
  const discovered = discoverHomes(paths).filter((h) => h.bot);
  const homesByBot = new Map();
  for (const home of discovered) {
    const list = homesByBot.get(home.bot) || [];
    list.push(home);
    homesByBot.set(home.bot, list);
  }

  let candidateBots;
  if (targetBotName) {
    candidateBots = [targetBotName];
  } else {
    const union = new Set([...botMetaByName.keys(), ...homesByBot.keys()]);
    candidateBots = [...union].sort((a, b) => a.localeCompare(b));
  }

  const synced = [];
  const skipped = [];

  for (const botName of candidateBots) {
    const meta = botMetaByName.get(botName) || {
      name: botName,
      role: 'user',
      defaultBrain: 'agy',
      allowedBrains: ['agy'],
    };

    let botHomes = (homesByBot.get(botName) || []).filter((h) => h.realpath !== sourceRealpath);
    if (botHomes.length === 0) {
      if (meta.role === 'admin' && !targetBotName) {
        for (const brainId of brainIds) {
          skipped.push({ bot: botName, brain: brainId, reason: 'shares-root-home' });
        }
        continue;
      }
      const createdPath = path.join(paths.homeBaseDir, botName);
      const ownerUser = paths.uid === 0 ? paths.userLookup(`clawbot-${botName}`) : null;
      ensureOwnedDir(createdPath, ownerUser, 0o700);
      const real = fs.realpathSync(createdPath);
      if (real === sourceRealpath) {
        for (const brainId of brainIds) {
          skipped.push({ bot: botName, brain: brainId, reason: 'shares-root-home' });
        }
        continue;
      }
      botHomes = [{ kind: 'sandbox-home', bot: botName, path: createdPath, realpath: real }];
    }

    for (const brainId of brainIds) {
      const spec = CREDENTIAL_SPECS[brainId];
      if (all && !forceAllRoles && meta.role === 'user' && !meta.allowedBrains.includes(brainId)) {
        skipped.push({
          bot: botName,
          brain: brainId,
          reason: 'brain-not-allowed',
          allowedBrains: meta.allowedBrains,
        });
        continue;
      }

      const sourcePrimary = path.join(sourceHome, spec.primary);
      if (!fs.existsSync(sourcePrimary)) {
        if (brainIds.length === 1) {
          throw createDomainError(
            'SOURCE_CREDENTIAL_MISSING',
            `Source credential not found for "${brainId}" at ${sourcePrimary}`,
          );
        }
        skipped.push({ bot: botName, brain: brainId, reason: 'source-credential-missing' });
        continue;
      }

      const ownerUser = paths.uid === 0 ? paths.userLookup(`clawbot-${botName}`) : null;
      for (const home of botHomes) {
        const files = copyCredentialToHome({
          sourceHome,
          targetHome: home.realpath,
          spec,
          ownerUser,
        });
        synced.push({
          bot: botName,
          brain: brainId,
          home: home.path,
          files,
        });
      }
    }
  }

  return {
    sourceHome,
    synced,
    skipped,
  };
}

function readProcHome(pid) {
  let raw;
  try {
    raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    return null;
  }
  for (const entry of raw.split('\0')) {
    if (entry.startsWith('HOME=')) {
      return entry.slice('HOME='.length);
    }
  }
  return '';
}

function defaultScanLingeringProcesses({ matchers, targetHomes, targetBots, includeRoot, uid, userLookup }) {
  let entries = [];
  try {
    entries = fs.readdirSync('/proc', { withFileTypes: true });
  } catch {
    return [];
  }

  const realTargetHomes = new Set();
  for (const h of targetHomes) {
    realTargetHomes.add(h);
    try {
      realTargetHomes.add(fs.realpathSync(h));
    } catch {}
  }

  const targetUids = new Set();
  if (includeRoot) targetUids.add(0);
  for (const botName of targetBots) {
    const u = userLookup(`clawbot-${botName}`);
    if (u) targetUids.add(u.uid);
  }

  const matches = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    if (pid === process.pid) continue;

    let cmdBuf;
    let procStat;
    try {
      procStat = fs.statSync(`/proc/${pid}`);
      cmdBuf = fs.readFileSync(`/proc/${pid}/cmdline`);
    } catch {
      continue;
    }
    if (!cmdBuf || cmdBuf.length === 0) continue;

    const argv = cmdBuf.toString('utf8').split('\0').filter(Boolean);
    if (argv.length === 0) continue;
    if (argv.some((token) => token.endsWith('/bin/clawbot.js') || token === 'bin/clawbot.js')) continue;

    const matchedToken = matchers.find((matcher) =>
      argv.some((arg) => {
        const base = path.basename(arg);
        return base === matcher || base.startsWith(`${matcher}-`) || base.includes(matcher);
      }),
    );
    if (!matchedToken) continue;

    const procHome = readProcHome(pid);
    if (procHome !== null && procHome !== '') {
      let resolvedProcHome = procHome;
      try {
        resolvedProcHome = fs.realpathSync(procHome);
      } catch {}
      if (!realTargetHomes.has(procHome) && !realTargetHomes.has(resolvedProcHome)) {
        continue;
      }
    } else if (targetUids.size > 0 && !targetUids.has(procStat.uid)) {
      continue;
    } else if (uid !== 0 && procStat.uid !== uid) {
      continue;
    }

    matches.push({
      pid,
      uid: procStat.uid,
      matcher: matchedToken,
      command: path.basename(argv[0]),
      home: procHome || null,
    });
  }

  return matches;
}

export function logoutAuth(options = {}) {
  const {
    brain = 'agy',
    bot: targetBotName,
    all = false,
    includeRoot = false,
    ...pathOverrides
  } = options;

  if (!all && !targetBotName && !includeRoot) {
    throw createDomainError(
      'INVALID_TARGET',
      'Specify --bot <name>, --all, or --include-root for auth logout.',
    );
  }
  if (targetBotName) validateBotName(targetBotName);

  const brainIds = resolveCredentialBrains(brain);
  const paths = resolveAdminPaths(pathOverrides);

  const targetHomeDirs = [];
  const seenDirs = new Set();
  const targetBots = new Set();

  const addCandidateDir = (dirPath, botName = null) => {
    if (botName) targetBots.add(botName);
    if (!fs.existsSync(dirPath)) return;
    const key = path.resolve(dirPath);
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    targetHomeDirs.push(key);
  };

  if (targetBotName) {
    targetBots.add(targetBotName);
    addCandidateDir(path.join(paths.homeBaseDir, targetBotName), targetBotName);
    addCandidateDir(path.join(paths.systemHomeDir, `clawbot-${targetBotName}`), targetBotName);
    for (const home of discoverHomes(paths)) {
      if (home.bot === targetBotName) {
        for (const p of home.paths) addCandidateDir(p, targetBotName);
      }
    }
  }

  if (all) {
    for (const botName of listConfiguredBotNames(paths.botsDir)) {
      addCandidateDir(path.join(paths.homeBaseDir, botName), botName);
      addCandidateDir(path.join(paths.systemHomeDir, `clawbot-${botName}`), botName);
    }
    for (const home of discoverHomes(paths)) {
      if (home.kind === 'root') continue;
      for (const p of home.paths) addCandidateDir(p, home.bot);
    }
  }

  if (includeRoot) {
    addCandidateDir(paths.rootHome, null);
  }

  const removedFiles = [];
  const alreadyAbsent = [];
  const processedRealTargets = new Set();

  for (const homeDir of targetHomeDirs) {
    for (const brainId of brainIds) {
      const spec = CREDENTIAL_SPECS[brainId];
      const tokenPath = path.join(homeDir, spec.primary);
      let canonicalTarget = tokenPath;
      try {
        const parentReal = fs.realpathSync(path.dirname(tokenPath));
        canonicalTarget = path.join(parentReal, path.basename(tokenPath));
      } catch {}

      if (processedRealTargets.has(canonicalTarget)) {
        continue;
      }
      processedRealTargets.add(canonicalTarget);

      try {
        fs.lstatSync(tokenPath);
        fs.unlinkSync(tokenPath);
        removedFiles.push(tokenPath);
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
          alreadyAbsent.push(tokenPath);
        } else {
          throw err;
        }
      }
    }
  }

  const matchers = [...new Set(brainIds.flatMap((id) => CREDENTIAL_SPECS[id].processMatchers))];
  const scanner = paths.procScanner || defaultScanLingeringProcesses;
  const lingeringProcesses = scanner({
    matchers,
    targetHomes: targetHomeDirs,
    targetBots: [...targetBots],
    includeRoot,
    uid: paths.uid,
    userLookup: paths.userLookup,
  });

  return {
    brains: brainIds,
    removedFiles,
    alreadyAbsent,
    lingeringProcesses,
  };
}
