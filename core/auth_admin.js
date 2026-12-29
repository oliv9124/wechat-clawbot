import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_DIR = path.resolve(MODULE_DIR, '..');
const DEFAULT_STARTER_DIR = path.join(DEFAULT_REPO_DIR, 'bots', 'starter-bot');

export const MAX_CREDENTIAL_READ_BYTES = 65536;

export const CREDENTIAL_SPECS = Object.freeze({
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Gemini CLI',
    binary: 'gemini',
    primary: '.gemini/oauth_creds.json',
    companions: Object.freeze(['.gemini/settings.json']),
    processMatchers: Object.freeze(['gemini']),
  }),
  agy: Object.freeze({
    id: 'agy',
    label: 'Antigravity CLI',
    binary: 'agy',
    primary: '.gemini/antigravity-cli/antigravity-oauth-token-unified',
    legacyPrimaries: Object.freeze(['.gemini/antigravity-cli/antigravity-oauth-token']),
    writableCompanions: Object.freeze(['.gemini/antigravity-cli/antigravity-oauth-token-unified-session']),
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
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code CLI',
    binary: 'claude',
    primary: '.claude/.credentials.json',
    companions: Object.freeze(['.claude/settings.json', '.claude/settings.local.json']),
    processMatchers: Object.freeze(['claude']),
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

function parseGroupMap(groupPath = '/etc/group') {
  const groups = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(groupPath, 'utf8');
  } catch {
    return groups;
  }
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(':');
    if (parts.length < 3) continue;
    const gid = Number(parts[2]);
    if (!Number.isInteger(gid)) continue;
    groups.set(parts[0], {
      name: parts[0],
      gid,
    });
  }
  return groups;
}

function createGroupLookup() {
  let cached = null;
  return (groupName) => {
    if (!cached) cached = parseGroupMap();
    return cached.get(groupName) || null;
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
  const sharedAuthDir = path.resolve(
    overrides.sharedAuthDir
      || process.env.CLAWBOT_SHARED_AUTH_DIR
      || (hasCustomRepo ? path.join(repoDir, '.shared-auth') : '/var/lib/clawbot/auth'),
  );
  const authGroup = String(overrides.authGroup || process.env.CLAWBOT_AUTH_GROUP || 'clawbot-auth').trim() || 'clawbot-auth';
  const groupLookup = overrides.groupLookup ?? createGroupLookup();
  const authGroupEntry = uid === 0 ? groupLookup(authGroup) : null;
  const authGid = overrides.authGid !== undefined
    ? overrides.authGid
    : (authGroupEntry ? authGroupEntry.gid : null);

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
    sharedAuthDir,
    authGroup,
    authGid,
    uid,
    isContainer,
    allowSharedUid,
    envPath: overrides.envPath ?? process.env.PATH ?? '',
    nodeVersion: overrides.nodeVersion ?? process.versions.node,
    userLookup: overrides.userLookup ?? createPasswdLookup(),
    groupLookup,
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
    if (uid !== null && gid !== null) {
      fs.chownSync(parentDir, uid, gid);
    }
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
    if (uid !== null && gid !== null) {
      fs.chownSync(tmpPath, uid, gid);
    }
    fs.chmodSync(tmpPath, mode);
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

function getCanonicalSlotPath(sharedAuthDir, brainId, relPath) {
  return path.join(sharedAuthDir, brainId, path.basename(relPath));
}

function getCanonicalCompanionPath(sharedAuthDir, brainId, relPath) {
  return path.join(sharedAuthDir, brainId, 'ro', path.basename(relPath));
}

function getPrimaryCandidates(spec) {
  return [spec.primary, ...(spec.legacyPrimaries || [])];
}

function inspectPrimaryCandidates(inspectOne, spec) {
  const variants = getPrimaryCandidates(spec).map((rel) => inspectOne(rel));
  const primary = variants.find((item) => item.present)
    || variants.find((item) => item.linkState === 'broken-link')
    || variants[0];
  return { primary, variants };
}

function resolveLegacyBooleanBrains(cfg, defaultBrain) {
  const out = [defaultBrain];
  for (const [flag, id] of [
    ['codex_brain', 'codex'],
    ['claude_brain', 'claude'],
    ['gemini_brain', 'gemini'],
  ]) {
    if (cfg?.[flag] && !out.includes(id)) out.push(id);
  }
  return out;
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
    effectiveAllowedBrains = [...explicitAllowBrains];
  } else if (existingCfg && Array.isArray(existingCfg.allowed_brains) && existingCfg.allowed_brains.length > 0) {
    effectiveAllowedBrains = normalizeAllowBrains(existingCfg.allowed_brains);
  } else {
    effectiveAllowedBrains = resolveLegacyBooleanBrains(existingCfg, effectiveDefaultBrain);
  }
  if (!effectiveAllowedBrains.includes(effectiveDefaultBrain)) {
    effectiveAllowedBrains = [effectiveDefaultBrain, ...effectiveAllowedBrains];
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
    codex_brain: effectiveAllowedBrains.includes('codex'),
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

export function setBotBrains(options = {}) {
  const {
    name: rawName,
    enable: rawEnable,
    disable: rawDisable,
    set: rawSet,
    defaultBrain: rawDefaultBrain,
    ...pathOverrides
  } = options;

  const name = validateBotName(rawName);
  const paths = resolveAdminPaths(pathOverrides);
  const botDir = path.join(paths.botsDir, name);
  const configPath = path.join(botDir, 'config.json');
  const existingCfg = readJsonOrNull(configPath);
  if (!existingCfg) {
    throw createDomainError(
      'BOT_NOT_FOUND',
      `Bot "${name}" is not configured yet. Run "clawbot bot add ${name}" first.`,
    );
  }

  const alertCfg = readJsonOrNull(paths.alertConfigPath);
  const ownerBot = alertCfg?.owner_bot || null;
  const { role, defaultBrain: currentDefault, allowedBrains: currentAllowed } = resolveBotRoleAndBrains(
    name,
    existingCfg,
    ownerBot,
  );

  const explicitDefault = rawDefaultBrain !== undefined && rawDefaultBrain !== null
    ? normalizeBrainId(rawDefaultBrain, 'INVALID_DEFAULT_BRAIN')
    : null;
  const setList = rawSet !== undefined && rawSet !== null
    ? normalizeAllowBrains(rawSet)
    : null;
  const enableList = rawEnable !== undefined && rawEnable !== null
    ? normalizeAllowBrains(rawEnable)
    : [];
  const disableList = rawDisable !== undefined && rawDisable !== null
    ? normalizeAllowBrains(rawDisable)
    : [];

  const nextDefault = explicitDefault || currentDefault;
  let nextAllowed = setList ? [...setList] : [...currentAllowed];

  for (const brainId of enableList) {
    if (!nextAllowed.includes(brainId)) {
      nextAllowed.push(brainId);
    }
  }

  if (disableList.includes(nextDefault)) {
    throw createDomainError(
      'CANNOT_DISABLE_DEFAULT_BRAIN',
      `Cannot disable active default_brain "${nextDefault}" for bot "${name}". Switch --default to another brain first.`,
    );
  }

  if (disableList.length > 0) {
    nextAllowed = nextAllowed.filter((brainId) => !disableList.includes(brainId));
  }

  if (setList && !explicitDefault && !nextAllowed.includes(nextDefault)) {
    throw createDomainError(
      'CANNOT_DISABLE_DEFAULT_BRAIN',
      `Cannot remove active default_brain "${nextDefault}" via --set for bot "${name}" without passing --default.`,
    );
  }

  if (!nextAllowed.includes(nextDefault)) {
    nextAllowed.push(nextDefault);
  }

  const nextConfig = {
    ...existingCfg,
    role,
    default_brain: nextDefault,
    allowed_brains: nextAllowed,
    codex_brain: nextAllowed.includes('codex'),
  };

  const initialMode = role === 'admin' ? 0o600 : 0o640;
  writeJsonAtomicWithPerms(configPath, nextConfig, { mode: initialMode });
  enforceBotConfigPermissions({
    botDir,
    configPath,
    name,
    role,
    uid: paths.uid,
    userLookup: paths.userLookup,
  });

  return {
    name,
    botDir,
    configPath,
    role,
    isOwnerBot: ownerBot === name,
    defaultBrain: nextDefault,
    allowedBrains: nextAllowed,
    configMode: formatModeOctal(fs.statSync(configPath).mode),
    botDirMode: formatModeOctal(fs.statSync(botDir).mode),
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
    ? normalizeBrainId(cfg.default_brain, 'INVALID_DEFAULT_BRAIN')
    : 'agy';
  let allowedBrains;
  if (Array.isArray(cfg.allowed_brains) && cfg.allowed_brains.length > 0) {
    allowedBrains = normalizeAllowBrains(cfg.allowed_brains);
  } else {
    allowedBrains = resolveLegacyBooleanBrains(cfg, defaultBrain);
  }
  if (!allowedBrains.includes(defaultBrain)) {
    allowedBrains = [defaultBrain, ...allowedBrains];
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
    sharedAuthDir: paths.sharedAuthDir,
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
    } else if (ownerEntry.role !== 'admin' && ownerEntry.isolationMode !== 'systemd-sandbox') {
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
        summary: ownerEntry.role === 'admin'
          ? `owner_bot bound to admin bot "${status.ownerBot}"`
          : `owner_bot bound to sandboxed bot "${status.ownerBot}"`,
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
    const nonRootOwner = paths.uid === 0 && bot.configUid !== 0;
    if (hasWorldAccess || hasGroupWrite || adminHasGroupAccess || nonRootOwner) {
      unsafeConfigs.push(
        nonRootOwner
          ? `${bot.name}(uid=${bot.configUid},mode=${bot.configMode})`
          : `${bot.name}(${bot.configMode})`,
      );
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

  const authReport = listAuth(paths);
  const driftedHomes = [];
  for (const home of authReport.homes) {
    const label = home.bot ? `${home.kind}:${home.bot}` : home.kind;
    for (const brainId of Object.keys(CREDENTIAL_SPECS)) {
      const slot = home.slots[brainId];
      const primaryVariants = slot?.primaryVariants || [];
      const driftedStates = new Set();
      for (const variant of primaryVariants) {
        const linkState = variant?.linkState;
        const isDriftedBotHome = home.kind !== 'root' && (linkState === 'copied-file' || linkState === 'broken-link');
        const isBrokenRootLink = home.kind === 'root' && linkState === 'broken-link';
        if (isDriftedBotHome || isBrokenRootLink) {
          driftedStates.add(linkState);
        }
      }
      for (const state of driftedStates) {
        driftedHomes.push(`${label}/${brainId}(${state})`);
      }
      const companionEntries = [
        ...(slot?.writableCompanions || []),
        ...(slot?.companions || []),
      ];
      for (const comp of companionEntries) {
        const compDrift = home.kind !== 'root'
          ? (comp.linkState === 'copied-file' || comp.linkState === 'broken-link')
          : (comp.linkState === 'broken-link' || (comp.isSymlink && comp.linkState === 'copied-file'));
        if (compDrift) {
          driftedHomes.push(`${label}/${brainId}:${path.basename(comp.path)}(${comp.linkState})`);
        }
      }
    }
  }
  checks.push({
    id: 'shared-auth-drift',
    status: driftedHomes.length > 0 ? 'warn' : 'ok',
    summary: driftedHomes.length > 0
      ? `Credential link drift detected: ${driftedHomes.join(', ')}`
      : 'All bot credential slots use shared auth symlinks or are absent',
    detail: driftedHomes,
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

function resolveExpectedCanonicalRealpath(canonicalPath) {
  if (!canonicalPath) return null;
  try {
    return fs.realpathSync(canonicalPath);
  } catch {}
  try {
    return path.join(fs.realpathSync(path.dirname(canonicalPath)), path.basename(canonicalPath));
  } catch {
    return path.resolve(canonicalPath);
  }
}

export function inspectCredentialFile(filePath, expectedCanonicalPath = null) {
  let lstat;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return {
        present: false,
        linkState: 'absent',
        isSymlink: false,
        targetPath: null,
        realpath: null,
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

  const isSymlink = lstat.isSymbolicLink();
  const targetPath = isSymlink ? fs.readlinkSync(filePath) : null;

  let stat;
  let realpath = null;
  try {
    stat = fs.statSync(filePath);
    realpath = fs.realpathSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP') {
      return {
        present: false,
        linkState: isSymlink ? 'broken-link' : 'absent',
        isSymlink,
        targetPath,
        realpath: null,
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
      linkState: 'absent',
      isSymlink,
      targetPath,
      realpath,
      path: filePath,
      size: 0,
      bytesRead: 0,
      truncated: false,
      modeOctal: null,
      mtimeMs: null,
      fingerprint: null,
    };
  }

  const canonicalRealpath = resolveExpectedCanonicalRealpath(expectedCanonicalPath);
  let linkState;
  if (canonicalRealpath) {
    linkState = isSymlink && realpath === canonicalRealpath ? 'shared-link' : 'copied-file';
  } else {
    linkState = isSymlink ? 'shared-link' : 'canonical-file';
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
    linkState,
    isSymlink,
    targetPath,
    realpath,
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
  const sharedSlots = {};
  for (const [brainId, spec] of Object.entries(CREDENTIAL_SPECS)) {
    const { primary, variants } = inspectPrimaryCandidates(
      (rel) => inspectCredentialFile(getCanonicalSlotPath(paths.sharedAuthDir, brainId, rel)),
      spec,
    );
    sharedSlots[brainId] = {
      primary,
      primaryVariants: variants,
      writableCompanions: (spec.writableCompanions || []).map((rel) =>
        inspectCredentialFile(getCanonicalSlotPath(paths.sharedAuthDir, brainId, rel)),
      ),
      companions: spec.companions.map((rel) =>
        inspectCredentialFile(getCanonicalCompanionPath(paths.sharedAuthDir, brainId, rel)),
      ),
    };
  }

  const homes = discoverHomes(paths).map((home) => {
    const slots = {};
    for (const [brainId, spec] of Object.entries(CREDENTIAL_SPECS)) {
      const { primary, variants } = inspectPrimaryCandidates(
        (rel) => inspectCredentialFile(
          path.join(home.realpath, rel),
          getCanonicalSlotPath(paths.sharedAuthDir, brainId, rel),
        ),
        spec,
      );
      slots[brainId] = {
        primary,
        primaryVariants: variants,
        writableCompanions: (spec.writableCompanions || []).map((rel) =>
          inspectCredentialFile(
            path.join(home.realpath, rel),
            getCanonicalSlotPath(paths.sharedAuthDir, brainId, rel),
          ),
        ),
        companions: spec.companions.map((rel) =>
          inspectCredentialFile(
            path.join(home.realpath, rel),
            getCanonicalCompanionPath(paths.sharedAuthDir, brainId, rel),
          ),
        ),
      };
    }
    return {
      ...home,
      slots,
    };
  });

  const presentByBrain = {};
  const sharedLinksByBrain = {};
  const driftedByBrain = {};
  for (const brainId of Object.keys(CREDENTIAL_SPECS)) {
    presentByBrain[brainId] = homes.filter((h) => h.slots[brainId]?.primary?.present).length;
    sharedLinksByBrain[brainId] = homes.filter((h) => h.slots[brainId]?.primary?.linkState === 'shared-link').length;
    driftedByBrain[brainId] = homes.filter((h) => {
      const state = h.slots[brainId]?.primary?.linkState;
      return state === 'copied-file' || state === 'broken-link';
    }).length;
  }

  return {
    sharedStore: {
      path: paths.sharedAuthDir,
      authGroup: paths.authGroup,
      slots: sharedSlots,
    },
    homes,
    summary: {
      totalHomes: homes.length,
      presentByBrain,
      sharedLinksByBrain,
      driftedByBrain,
    },
  };
}

function ensureOwnedDir(dirPath, ownerUser, mode = 0o700) {
  fs.mkdirSync(dirPath, { recursive: true, mode });
  if (ownerUser) {
    fs.chownSync(dirPath, ownerUser.uid, ownerUser.gid);
  }
  fs.chmodSync(dirPath, mode);
}

function isRegularFileNoFollow(filePath) {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isReadableFileFollow(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveSourceCredentialPath({
  explicitFromHome,
  canonicalPath,
  legacyCanonicalPath = null,
  rootHome,
  relPath,
}) {
  if (explicitFromHome) {
    const candidate = path.join(explicitFromHome, relPath);
    if (isReadableFileFollow(candidate)) {
      return candidate;
    }
  }
  const rootCandidate = path.join(rootHome, relPath);
  if (isRegularFileNoFollow(canonicalPath)) {
    if (
      isRegularFileNoFollow(rootCandidate)
      && fs.lstatSync(rootCandidate).mtimeMs > fs.lstatSync(canonicalPath).mtimeMs
    ) {
      return rootCandidate;
    }
    return canonicalPath;
  }
  if (isRegularFileNoFollow(rootCandidate)) {
    return rootCandidate;
  }
  if (isReadableFileFollow(rootCandidate)) {
    return rootCandidate;
  }
  if (legacyCanonicalPath && isRegularFileNoFollow(legacyCanonicalPath)) {
    return legacyCanonicalPath;
  }
  return null;
}

function ensureSharedAuthDirs(paths, brainId) {
  const hasSharedGroup = paths.uid === 0 && Number.isInteger(paths.authGid);
  const dirMode = hasSharedGroup ? 0o2770 : 0o700;
  const fileMode = hasSharedGroup ? 0o660 : 0o600;
  const roDirMode = hasSharedGroup ? 0o0750 : 0o700;
  const roFileMode = hasSharedGroup ? 0o0640 : 0o600;
  const owner = hasSharedGroup
    ? { uid: 0, gid: paths.authGid }
    : (paths.uid === 0 ? { uid: 0, gid: 0 } : null);

  const parentDir = path.dirname(paths.sharedAuthDir);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  }
  ensureOwnedDir(paths.sharedAuthDir, owner, dirMode);
  const brainDir = path.join(paths.sharedAuthDir, brainId);
  ensureOwnedDir(brainDir, owner, dirMode);
  const roDir = path.join(brainDir, 'ro');
  ensureOwnedDir(roDir, owner, roDirMode);

  return { dirMode, fileMode, roDirMode, roFileMode, owner };
}

function pickNewestCandidate(candidates) {
  if (candidates.length === 0) return null;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].mtimeMs > best.mtimeMs) {
      best = candidates[i];
    }
  }
  return best;
}

function resolveActivePrimarySource({ explicitFromHome, sharedAuthDir, rootHome, spec }) {
  const candidates = getPrimaryCandidates(spec);
  if (explicitFromHome) {
    const fromMatches = [];
    for (const rel of candidates) {
      const filePath = path.join(explicitFromHome, rel);
      if (isReadableFileFollow(filePath)) {
        fromMatches.push({
          rel,
          sourcePath: filePath,
          canonicalPath: getCanonicalSlotPath(sharedAuthDir, spec.id, rel),
          mtimeMs: fs.statSync(filePath).mtimeMs,
        });
      }
    }
    const picked = pickNewestCandidate(fromMatches);
    if (picked) return picked;
  }

  const canonicalRegulars = [];
  const rootRegulars = [];
  const rootReadable = [];
  for (const rel of candidates) {
    const canonicalPath = getCanonicalSlotPath(sharedAuthDir, spec.id, rel);
    const rootPath = path.join(rootHome, rel);
    if (isRegularFileNoFollow(canonicalPath)) {
      canonicalRegulars.push({
        rel,
        sourcePath: canonicalPath,
        canonicalPath,
        mtimeMs: fs.lstatSync(canonicalPath).mtimeMs,
      });
    }
    if (isRegularFileNoFollow(rootPath)) {
      rootRegulars.push({
        rel,
        sourcePath: rootPath,
        canonicalPath,
        mtimeMs: fs.lstatSync(rootPath).mtimeMs,
      });
    } else if (isReadableFileFollow(rootPath)) {
      rootReadable.push({
        rel,
        sourcePath: rootPath,
        canonicalPath,
        mtimeMs: fs.statSync(rootPath).mtimeMs,
      });
    }
  }

  const bestCanonical = pickNewestCandidate(canonicalRegulars);
  const bestRoot = pickNewestCandidate(rootRegulars);
  if (bestCanonical) {
    const rootIsNewerFormat = bestRoot
      && bestRoot.rel === spec.primary
      && bestCanonical.rel !== spec.primary
      && !isRegularFileNoFollow(bestRoot.canonicalPath);
    if (bestRoot && (bestRoot.mtimeMs > bestCanonical.mtimeMs || rootIsNewerFormat)) {
      return bestRoot;
    }
    return bestCanonical;
  }
  if (bestRoot) return bestRoot;
  return pickNewestCandidate(rootReadable);
}

function consolidateBrainToSharedStore({ paths, spec, explicitFromHome }) {
  const activePrimary = resolveActivePrimarySource({
    explicitFromHome,
    sharedAuthDir: paths.sharedAuthDir,
    rootHome: paths.rootHome,
    spec,
  });
  if (!activePrimary) {
    return null;
  }

  const { dirMode, fileMode, roDirMode, roFileMode, owner } = ensureSharedAuthDirs(paths, spec.id);
  const primaryContent = fs.readFileSync(activePrimary.sourcePath);
  writeFileAtomic(activePrimary.canonicalPath, primaryContent, {
    mode: fileMode,
    uid: owner ? owner.uid : null,
    gid: owner ? owner.gid : null,
    dirMode,
  });

  const canonicalFiles = [
    { rel: activePrimary.rel, canonicalPath: activePrimary.canonicalPath },
  ];
  const writableFiles = [];
  const legacyCompanions = [];

  for (const writableRel of spec.writableCompanions || []) {
    const canonicalWritable = getCanonicalSlotPath(paths.sharedAuthDir, spec.id, writableRel);
    const writableSource = resolveSourceCredentialPath({
      explicitFromHome,
      canonicalPath: canonicalWritable,
      rootHome: paths.rootHome,
      relPath: writableRel,
    });
    if (!writableSource) continue;
    const writableContent = fs.readFileSync(writableSource);
    writeFileAtomic(canonicalWritable, writableContent, {
      mode: fileMode,
      uid: owner ? owner.uid : null,
      gid: owner ? owner.gid : null,
      dirMode,
    });
    const entry = { rel: writableRel, canonicalPath: canonicalWritable };
    canonicalFiles.push(entry);
    writableFiles.push(entry);
  }

  const stalePrimaries = getPrimaryCandidates(spec)
    .filter((rel) => rel !== activePrimary.rel)
    .map((rel) => ({
      oldRel: rel,
      oldCanonicalPath: getCanonicalSlotPath(paths.sharedAuthDir, spec.id, rel),
      newRel: activePrimary.rel,
      newCanonicalPath: activePrimary.canonicalPath,
      extraLinks: writableFiles,
    }));

  for (const companionRel of spec.companions) {
    const canonicalCompanion = getCanonicalCompanionPath(paths.sharedAuthDir, spec.id, companionRel);
    const legacyCompanion = getCanonicalSlotPath(paths.sharedAuthDir, spec.id, companionRel);
    const companionSource = resolveSourceCredentialPath({
      explicitFromHome,
      canonicalPath: canonicalCompanion,
      legacyCanonicalPath: legacyCompanion,
      rootHome: paths.rootHome,
      relPath: companionRel,
    });
    if (!companionSource) continue;
    const companionContent = fs.readFileSync(companionSource);
    writeFileAtomic(canonicalCompanion, companionContent, {
      mode: roFileMode,
      uid: owner ? owner.uid : null,
      gid: owner ? owner.gid : null,
      dirMode: roDirMode,
    });
    canonicalFiles.push({ rel: companionRel, canonicalPath: canonicalCompanion });
    legacyCompanions.push({
      oldRel: companionRel,
      oldCanonicalPath: legacyCompanion,
      newRel: companionRel,
      newCanonicalPath: canonicalCompanion,
      extraLinks: [],
    });
  }

  return { canonicalFiles, stalePrimaries, legacyCompanions };
}

function migrateStaleSharedLinks(allKnownHomes, migrations, paths) {
  for (const { oldRel, oldCanonicalPath, newRel, newCanonicalPath, extraLinks } of migrations) {
    const expectedOldReal = resolveExpectedCanonicalRealpath(oldCanonicalPath);
    for (const home of allKnownHomes) {
      const oldSlot = path.join(home.realpath, oldRel);
      try {
        const st = fs.lstatSync(oldSlot);
        if (!st.isSymbolicLink()) continue;
        const linkTarget = fs.readlinkSync(oldSlot);
        const resolvedTarget = path.resolve(path.dirname(oldSlot), linkTarget);
        let targetReal = resolvedTarget;
        try {
          targetReal = fs.realpathSync(oldSlot);
        } catch {}
        if (resolvedTarget !== path.resolve(oldCanonicalPath) && (!expectedOldReal || targetReal !== expectedOldReal)) {
          continue;
        }
        const ownerUser = paths.uid === 0
          ? (home.kind === 'root' ? { uid: 0, gid: 0 } : (home.bot ? paths.userLookup(`clawbot-${home.bot}`) : null))
          : null;
        replaceWithSymlinkAtomic(newCanonicalPath, path.join(home.realpath, newRel), ownerUser);
        for (const extra of extraLinks) {
          replaceWithSymlinkAtomic(extra.canonicalPath, path.join(home.realpath, extra.rel), ownerUser);
        }
        if (oldRel !== newRel) {
          fs.unlinkSync(oldSlot);
        }
      } catch {}
    }
    try {
      const oldStat = fs.lstatSync(oldCanonicalPath);
      if (oldStat.isFile() || oldStat.isSymbolicLink()) {
        fs.rmSync(oldCanonicalPath, { force: true });
      }
    } catch {}
  }
}

function replaceWithSymlinkAtomic(canonicalPath, slotPath, ownerUser) {
  const parentDir = path.dirname(slotPath);
  const tmpLink = path.join(
    parentDir,
    `.${path.basename(slotPath)}.lnk-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.symlinkSync(canonicalPath, tmpLink);
    if (ownerUser) {
      fs.lchownSync(tmpLink, ownerUser.uid, ownerUser.gid);
    }
    try {
      const existingStat = fs.lstatSync(slotPath);
      if (existingStat.isDirectory()) {
        fs.rmSync(slotPath, { recursive: true, force: true });
      }
    } catch {}
    fs.renameSync(tmpLink, slotPath);
  } catch (err) {
    try {
      fs.rmSync(tmpLink, { force: true });
    } catch {}
    throw err;
  }
}

function linkCredentialToHome({ canonicalFiles, stalePrimaries = [], targetHome, ownerUser, touchHomePerms = true }) {
  if (touchHomePerms || !fs.existsSync(targetHome)) {
    ensureOwnedDir(targetHome, ownerUser, 0o700);
  }
  const linkedFiles = [];
  for (const { rel, canonicalPath } of canonicalFiles) {
    const relParts = rel.split('/');
    let walkDir = targetHome;
    for (let i = 0; i < relParts.length - 1; i += 1) {
      walkDir = path.join(walkDir, relParts[i]);
      ensureOwnedDir(walkDir, ownerUser, 0o700);
    }
    const dst = path.join(targetHome, rel);
    replaceWithSymlinkAtomic(canonicalPath, dst, ownerUser);
    linkedFiles.push(inspectCredentialFile(dst, canonicalPath));
  }
  for (const { oldRel } of stalePrimaries) {
    const staleSlot = path.join(targetHome, oldRel);
    try {
      const st = fs.lstatSync(staleSlot);
      if (st.isFile() || st.isSymbolicLink()) {
        fs.unlinkSync(staleSlot);
      }
    } catch {}
  }
  return linkedFiles;
}

export function syncAuth(options = {}) {
  const {
    brain = 'agy',
    bot: targetBotName,
    all = false,
    fromHome,
    ...pathOverrides
  } = options;

  if (!all && !targetBotName) {
    throw createDomainError('INVALID_TARGET', 'Specify either --bot <name> or --all for auth sync.');
  }
  if (targetBotName) validateBotName(targetBotName);

  const brainIds = resolveCredentialBrains(brain);
  const paths = resolveAdminPaths(pathOverrides);
  const explicitFromHome = fromHome !== undefined && fromHome !== null && String(fromHome).trim() !== ''
    ? path.resolve(fromHome)
    : null;

  let rootRealpath = paths.rootHome;
  try {
    rootRealpath = fs.realpathSync(paths.rootHome);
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

  const canonicalByBrain = new Map();
  const stalePrimariesByBrain = new Map();
  const legacyCompanionsByBrain = new Map();
  const sharedFiles = {};
  const synced = [];
  const skipped = [];

  for (const brainId of brainIds) {
    const spec = CREDENTIAL_SPECS[brainId];
    const consolidated = consolidateBrainToSharedStore({
      paths,
      spec,
      explicitFromHome,
    });
    if (!consolidated) {
      if (brainIds.length === 1) {
        const missingAt = path.join(explicitFromHome || paths.rootHome, spec.primary);
        throw createDomainError(
          'SOURCE_CREDENTIAL_MISSING',
          `Source credential not found for "${brainId}" at ${missingAt}`,
        );
      }
      for (const botName of candidateBots) {
        skipped.push({ bot: botName, brain: brainId, reason: 'source-credential-missing' });
      }
      continue;
    }

    const { canonicalFiles, stalePrimaries, legacyCompanions } = consolidated;
    canonicalByBrain.set(brainId, canonicalFiles);
    stalePrimariesByBrain.set(brainId, stalePrimaries);
    legacyCompanionsByBrain.set(brainId, legacyCompanions);
    sharedFiles[brainId] = canonicalFiles.map(({ canonicalPath }) => inspectCredentialFile(canonicalPath));

    if (fs.existsSync(paths.rootHome)) {
      const rootOwner = paths.uid === 0 ? { uid: 0, gid: 0 } : null;
      linkCredentialToHome({
        canonicalFiles,
        stalePrimaries,
        targetHome: rootRealpath,
        ownerUser: rootOwner,
        touchHomePerms: false,
      });
    }
  }

  for (const botName of candidateBots) {
    const meta = botMetaByName.get(botName) || {
      name: botName,
      role: 'user',
    };

    let botHomes = (homesByBot.get(botName) || []).filter((h) => h.realpath !== rootRealpath);
    let usesRootHome = false;
    if (botHomes.length === 0) {
      if (meta.role === 'admin') {
        usesRootHome = true;
      } else {
        const createdPath = path.join(paths.homeBaseDir, botName);
        const ownerUser = paths.uid === 0 ? paths.userLookup(`clawbot-${botName}`) : null;
        ensureOwnedDir(createdPath, ownerUser, 0o700);
        const real = fs.realpathSync(createdPath);
        if (real === rootRealpath) {
          usesRootHome = true;
        } else {
          botHomes = [{ kind: 'sandbox-home', bot: botName, path: createdPath, realpath: real }];
        }
      }
    }

    for (const brainId of brainIds) {
      const canonicalFiles = canonicalByBrain.get(brainId);
      if (!canonicalFiles) continue;
      const stalePrimaries = stalePrimariesByBrain.get(brainId) || [];

      if (usesRootHome) {
        const rootOwner = paths.uid === 0 ? { uid: 0, gid: 0 } : null;
        const files = linkCredentialToHome({
          canonicalFiles,
          stalePrimaries,
          targetHome: fs.existsSync(paths.rootHome) ? rootRealpath : paths.rootHome,
          ownerUser: rootOwner,
          touchHomePerms: !fs.existsSync(paths.rootHome),
        });
        synced.push({
          bot: botName,
          brain: brainId,
          home: paths.rootHome,
          files,
        });
        continue;
      }

      const ownerUser = paths.uid === 0 ? paths.userLookup(`clawbot-${botName}`) : null;
      for (const home of botHomes) {
        const files = linkCredentialToHome({
          canonicalFiles,
          stalePrimaries,
          targetHome: home.realpath,
          ownerUser,
          touchHomePerms: true,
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

  const allKnownHomes = discoverHomes(paths);
  for (const staleList of stalePrimariesByBrain.values()) {
    migrateStaleSharedLinks(allKnownHomes, staleList, paths);
  }
  for (const legacyList of legacyCompanionsByBrain.values()) {
    migrateStaleSharedLinks(allKnownHomes, legacyList, paths);
  }

  return {
    sharedAuthDir: paths.sharedAuthDir,
    sourceHome: explicitFromHome || paths.rootHome,
    sharedFiles,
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

function pathExistsNoFollow(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function removeSlotFileIdempotent(filePath, processedSlotTargets, removedFiles, alreadyAbsent) {
  let slotTarget = path.resolve(filePath);
  try {
    const parentReal = fs.realpathSync(path.dirname(filePath));
    slotTarget = path.join(parentReal, path.basename(filePath));
  } catch {}

  if (processedSlotTargets.has(slotTarget)) {
    return;
  }
  processedSlotTargets.add(slotTarget);

  try {
    fs.lstatSync(filePath);
    fs.unlinkSync(filePath);
    removedFiles.push(filePath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      alreadyAbsent.push(filePath);
    } else {
      throw err;
    }
  }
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

  let rootRealpath = path.resolve(paths.rootHome);
  try {
    rootRealpath = fs.realpathSync(paths.rootHome);
  } catch {}

  const targetHomeDirs = [];
  const seenDirs = new Set();
  const targetBots = new Set();

  const addCandidateDir = (dirPath, botName = null, allowRoot = false) => {
    if (botName) targetBots.add(botName);
    if (!fs.existsSync(dirPath)) return;
    const key = path.resolve(dirPath);
    let realKey = key;
    try {
      realKey = fs.realpathSync(key);
    } catch {}
    if (!allowRoot && realKey === rootRealpath) return;
    if (seenDirs.has(realKey)) return;
    seenDirs.add(realKey);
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
    addCandidateDir(paths.rootHome, null, true);
  }

  const removedFiles = [];
  const alreadyAbsent = [];
  const processedSlotTargets = new Set();

  for (const homeDir of targetHomeDirs) {
    for (const brainId of brainIds) {
      const spec = CREDENTIAL_SPECS[brainId];
      let matchedAnyPrimary = false;
      for (const rel of getPrimaryCandidates(spec)) {
        const tokenPath = path.join(homeDir, rel);
        if (pathExistsNoFollow(tokenPath)) {
          matchedAnyPrimary = true;
          removeSlotFileIdempotent(tokenPath, processedSlotTargets, removedFiles, alreadyAbsent);
        }
      }
      if (!matchedAnyPrimary) {
        removeSlotFileIdempotent(path.join(homeDir, spec.primary), processedSlotTargets, removedFiles, alreadyAbsent);
      }
      for (const writableRel of spec.writableCompanions || []) {
        const writablePath = path.join(homeDir, writableRel);
        if (pathExistsNoFollow(writablePath)) {
          removeSlotFileIdempotent(writablePath, processedSlotTargets, removedFiles, alreadyAbsent);
        }
      }
    }
  }

  if (includeRoot) {
    for (const brainId of brainIds) {
      const spec = CREDENTIAL_SPECS[brainId];
      if (!fs.existsSync(paths.rootHome)) {
        alreadyAbsent.push(path.join(paths.rootHome, spec.primary));
      }
      let matchedCanonicalPrimary = false;
      for (const rel of getPrimaryCandidates(spec)) {
        const canonicalPrimary = getCanonicalSlotPath(paths.sharedAuthDir, brainId, rel);
        if (pathExistsNoFollow(canonicalPrimary)) {
          matchedCanonicalPrimary = true;
          removeSlotFileIdempotent(canonicalPrimary, processedSlotTargets, removedFiles, alreadyAbsent);
        }
      }
      if (!matchedCanonicalPrimary) {
        const fallbackCanonical = getCanonicalSlotPath(paths.sharedAuthDir, brainId, spec.primary);
        removeSlotFileIdempotent(fallbackCanonical, processedSlotTargets, removedFiles, alreadyAbsent);
      }
      for (const writableRel of spec.writableCompanions || []) {
        const canonicalWritable = getCanonicalSlotPath(paths.sharedAuthDir, brainId, writableRel);
        if (pathExistsNoFollow(canonicalWritable)) {
          removeSlotFileIdempotent(canonicalWritable, processedSlotTargets, removedFiles, alreadyAbsent);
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
