import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_CREDENTIAL_READ_BYTES,
  addBot,
  discoverHomes,
  listAuth,
  logoutAuth,
  runDoctor,
  setBotBrains,
  syncAuth,
} from '../core/auth_admin.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLAWBOT_BIN = path.join(REPO_ROOT, 'bin', 'clawbot.js');
const NEW_BOT_SH = path.join(REPO_ROOT, 'scripts', 'new_bot.sh');
const INSTALL_SANDBOX_SH = path.join(REPO_ROOT, 'deploy', 'sandbox', 'install_sandbox.sh');
const AUTH_SYNC_PY = path.join(REPO_ROOT, 'deploy', 'sandbox', 'clawbot-auth-sync.py');
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

function createFixtureLayout(sandbox) {
  const repoDir = path.join(sandbox.tmpDir, 'repo');
  const botsDir = path.join(repoDir, 'bots');
  const starterDir = path.join(botsDir, 'starter-bot');
  const alertConfigPath = path.join(sandbox.tmpDir, 'etc-clawbot', 'alert.json');
  const rootHome = path.join(sandbox.tmpDir, 'root-home');
  const homeBaseDir = path.join(sandbox.tmpDir, 'var-lib-clawbot-home');
  const systemHomeDir = path.join(sandbox.tmpDir, 'system-home');
  const systemdDir = path.join(sandbox.tmpDir, 'etc-systemd-system');
  const sharedAuthDir = path.join(sandbox.tmpDir, 'var-lib-clawbot-auth');
  const sandboxConfPath = path.join(sandbox.tmpDir, 'etc-clawbot', 'sandbox.conf');

  fs.mkdirSync(starterDir, { recursive: true });
  fs.mkdirSync(rootHome, { recursive: true });
  fs.mkdirSync(homeBaseDir, { recursive: true });
  fs.mkdirSync(systemHomeDir, { recursive: true });
  fs.mkdirSync(systemdDir, { recursive: true });

  const realStarter = path.join(REPO_ROOT, 'bots', 'starter-bot');
  for (const entry of fs.readdirSync(realStarter, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === 'config.json') continue;
    fs.copyFileSync(path.join(realStarter, entry.name), path.join(starterDir, entry.name));
  }

  const cliEnv = (extra = {}) =>
    sandbox.env({
      CLAWBOT_REPO_DIR: repoDir,
      CLAWBOT_BOTS_DIR: botsDir,
      CLAWBOT_ALERT_CONFIG: alertConfigPath,
      CLAWBOT_ROOT_HOME: rootHome,
      CLAWBOT_HOMEBASE: homeBaseDir,
      CLAWBOT_SYSTEM_HOME: systemHomeDir,
      CLAWBOT_SYSTEMD_DIR: systemdDir,
      CLAWBOT_SHARED_AUTH_DIR: sharedAuthDir,
      ...(IS_ROOT ? { CLAWBOT_AUTH_GROUP: 'root' } : {}),
      ...extra,
    });

  return {
    repoDir,
    botsDir,
    starterDir,
    alertConfigPath,
    sandboxConfPath,
    rootHome,
    homeBaseDir,
    systemHomeDir,
    systemdDir,
    sharedAuthDir,
    paths: {
      repoDir,
      botsDir,
      alertConfigPath,
      rootHome,
      homeBaseDir,
      systemHomeDir,
      systemdDir,
      sharedAuthDir,
      ...(IS_ROOT ? { authGroup: 'root' } : {}),
    },
    cliEnv,
  };
}

function findRegularFilesNamed(rootDir, targetName, acc = []) {
  if (!fs.existsSync(rootDir)) return acc;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      findRegularFilesNamed(fullPath, targetName, acc);
    } else if (entry.isFile() && entry.name === targetName) {
      acc.push(fullPath);
    }
  }
  return acc;
}

function findEntriesNamed(rootDir, targetName, acc = []) {
  if (!fs.existsSync(rootDir)) return acc;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.name === targetName && (entry.isFile() || entry.isSymbolicLink())) {
      acc.push(fullPath);
    }
    if (!entry.isSymbolicLink() && entry.isDirectory()) {
      findEntriesNamed(fullPath, targetName, acc);
    }
  }
  return acc;
}

test('addBot defaults allowed_brains role-independently and clawbot bot brains toggles brains across admin and user bots', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    fs.mkdirSync(path.dirname(fx.alertConfigPath), { recursive: true });
    fs.writeFileSync(
      fx.alertConfigPath,
      JSON.stringify({ email: { host: 'smtp.example.com', port: 465 } }, null, 2),
      { mode: 0o600 },
    );

    const first = addBot({
      name: 'admin-bot',
      ...fx.paths,
    });
    assert.equal(first.created, true);
    assert.equal(first.role, 'admin');
    assert.equal(first.isOwnerBot, true);
    assert.equal(first.port, 18888);
    assert.equal(first.defaultBrain, 'agy');
    assert.deepEqual(first.allowedBrains, ['agy']);
    assert.equal(first.configMode, '0600');
    assert.equal(first.botDirMode, '0700');

    const alertAfterFirst = JSON.parse(fs.readFileSync(fx.alertConfigPath, 'utf8'));
    assert.equal(alertAfterFirst.owner_bot, 'admin-bot');
    assert.equal(alertAfterFirst.dedupe_hours, 6);
    assert.equal(alertAfterFirst.email.host, 'smtp.example.com');
    assert.equal((fs.statSync(fx.alertConfigPath).mode & 0o777).toString(8), '600');

    const second = addBot({
      name: 'family-bot',
      ...fx.paths,
    });
    assert.equal(second.created, true);
    assert.equal(second.role, 'user');
    assert.equal(second.isOwnerBot, false);
    assert.equal(second.port, 18889);
    assert.equal(second.defaultBrain, 'agy');
    assert.deepEqual(second.allowedBrains, ['agy']);
    assert.equal(second.configMode, '0640');

    const enabledRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'bot', 'brains', 'family-bot', '--enable', 'codex', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const enabled = JSON.parse(enabledRaw);
    assert.equal(enabled.role, 'user');
    assert.equal(enabled.defaultBrain, 'agy');
    assert.deepEqual(enabled.allowedBrains, ['agy', 'codex']);
    assert.equal(enabled.configMode, '0640');

    const switchedDefaultRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'bot', 'brains', 'family-bot', '--default', 'codex', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const switchedDefault = JSON.parse(switchedDefaultRaw);
    assert.equal(switchedDefault.defaultBrain, 'codex');
    assert.deepEqual(switchedDefault.allowedBrains, ['agy', 'codex']);

    const blockedDisable = spawnSync(
      process.execPath,
      [CLAWBOT_BIN, 'bot', 'brains', 'family-bot', '--disable', 'codex', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    assert.equal(blockedDisable.status, 1);
    assert.match(blockedDisable.stderr, /Cannot disable active default_brain "codex"/);

    assert.throws(
      () => setBotBrains({ name: 'family-bot', disable: 'codex', ...fx.paths }),
      (err) => err.code === 'CANNOT_DISABLE_DEFAULT_BRAIN',
    );

    const disabledRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'bot', 'brains', 'family-bot', '--default', 'agy', '--disable', 'codex', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const disabled = JSON.parse(disabledRaw);
    assert.equal(disabled.defaultBrain, 'agy');
    assert.deepEqual(disabled.allowedBrains, ['agy']);
    assert.equal(disabled.configMode, '0640');

    const adminBrainsRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'bot', 'brains', 'admin-bot', '--set', 'agy,codex', '--default', 'codex', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const adminBrains = JSON.parse(adminBrainsRaw);
    assert.equal(adminBrains.role, 'admin');
    assert.equal(adminBrains.defaultBrain, 'codex');
    assert.deepEqual(adminBrains.allowedBrains, ['agy', 'codex']);
    assert.equal(adminBrains.configMode, '0600');

    if (IS_ROOT) {
      const locked = setBotBrains({
        name: 'family-bot',
        enable: 'codex',
        ...fx.paths,
        uid: 0,
        userLookup: (u) => (u === 'clawbot-family-bot' ? { username: u, uid: 0, gid: 0, home: '' } : null),
      });
      assert.equal(locked.botDirMode, '1770');
      assert.equal(locked.configMode, '0640');
    }

    const adminCfgBefore = JSON.parse(fs.readFileSync(first.configPath, 'utf8'));
    adminCfgBefore.bot_token = 'wx-bot-tok-2';
    adminCfgBefore.authorized_user_id = 'wx_user_001';
    fs.writeFileSync(first.configPath, JSON.stringify(adminCfgBefore, null, 2), { mode: 0o600 });
    fs.unlinkSync(path.join(first.botDir, 'topics.json'));

    const rerun = addBot({
      name: 'admin-bot',
      ...fx.paths,
    });
    assert.equal(rerun.created, false);
    assert.equal(rerun.port, 18888);
    assert.equal(rerun.role, 'admin');
    assert.deepEqual(rerun.allowedBrains, ['agy', 'codex']);
    assert.equal(fs.existsSync(path.join(first.botDir, 'topics.json')), true);

    const adminCfgAfter = JSON.parse(fs.readFileSync(first.configPath, 'utf8'));
    assert.equal(adminCfgAfter.webhook_key, adminCfgBefore.webhook_key);
    assert.equal(adminCfgAfter.bot_token, 'wx-bot-tok-2');
    assert.equal(adminCfgAfter.authorized_user_id, 'wx_user_001');

    execFileSync('bash', [NEW_BOT_SH, 'guest-bot', '18895', '--role', 'user', '--allow-brains', 'agy,codex'], {
      env: fx.cliEnv(),
      stdio: 'pipe',
    });
    const guestCfg = JSON.parse(fs.readFileSync(path.join(fx.botsDir, 'guest-bot', 'config.json'), 'utf8'));
    assert.equal(guestCfg.port, 18895);
    assert.equal(guestCfg.role, 'user');
    assert.deepEqual(guestCfg.allowed_brains, ['agy', 'codex']);
  } finally {
    await sandbox.cleanup();
  }
});

test('getStatus and runDoctor report roles, isolation modes, shared-auth-drift warnings, and container UID checks', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    sandbox.createFakeBinary('agy', 'process.stdout.write("ok\\n");\n');
    sandbox.createFakeBinary('codex', 'process.stdout.write("ok\\n");\n');

    addBot({ name: 'admin-bot', ...fx.paths });
    addBot({ name: 'family-bot', ...fx.paths });

    fs.mkdirSync(path.join(fx.systemdDir, ['clawbot-routine', 'admin-bot.service.d'].join('@')), { recursive: true });
    fs.writeFileSync(
      path.join(fx.systemdDir, ['clawbot-routine', 'admin-bot.service.d'].join('@'), '10-root.conf'),
      '[Service]\nUser=root\n',
    );
    fs.mkdirSync(path.join(fx.systemdDir, 'clawbot-family-bot.slice.d'), { recursive: true });
    fs.writeFileSync(
      path.join(fx.systemdDir, 'clawbot-family-bot.slice.d', '10-limits.conf'),
      '[Slice]\nMemoryMax=1G\nCPUQuota=100%\nTasksMax=300\n',
    );

    const statusOut = execFileSync(process.execPath, [CLAWBOT_BIN, 'status', '--json'], {
      env: fx.cliEnv(),
      encoding: 'utf8',
    });
    const status = JSON.parse(statusOut);
    assert.equal(status.ownerBot, 'admin-bot');
    assert.equal(status.sharedAuthDir, fx.sharedAuthDir);
    assert.equal(status.bots.length, 2);
    assert.equal(status.bots[0].name, 'admin-bot');
    assert.equal(status.bots[0].role, 'admin');
    assert.equal(status.bots[0].isOwnerBot, true);
    assert.equal(status.bots[0].isolationMode, 'admin-override');
    assert.equal(status.bots[0].sliceLimits, null);

    assert.equal(status.bots[1].name, 'family-bot');
    assert.equal(status.bots[1].role, 'user');
    assert.equal(status.bots[1].isOwnerBot, false);
    assert.equal(status.bots[1].isolationMode, 'systemd-sandbox');
    assert.deepEqual(status.bots[1].sliceLimits, {
      memory: '1G',
      cpu: '100%',
      tasks: '300',
    });

    const healthyDoctor = runDoctor({
      ...fx.paths,
      envPath: fx.cliEnv().PATH,
    });
    assert.equal(healthyDoctor.ok, true);
    assert.equal(healthyDoctor.checks.find((c) => c.id === 'shared-auth-drift')?.status, 'ok');

    const familyAgyDir = path.join(fx.homeBaseDir, 'family-bot', '.gemini', 'antigravity-cli');
    const familyCodexDir = path.join(fx.homeBaseDir, 'family-bot', '.codex');
    fs.mkdirSync(familyAgyDir, { recursive: true });
    fs.mkdirSync(familyCodexDir, { recursive: true });
    fs.writeFileSync(path.join(familyAgyDir, 'antigravity-oauth-token'), 'legacy-copied-token', { mode: 0o600 });
    fs.symlinkSync(path.join(fx.sharedAuthDir, 'codex', 'missing-auth.json'), path.join(familyCodexDir, 'auth.json'));

    const driftedDoctor = runDoctor({
      ...fx.paths,
      envPath: fx.cliEnv().PATH,
    });
    assert.equal(driftedDoctor.ok, true);
    const driftCheck = driftedDoctor.checks.find((c) => c.id === 'shared-auth-drift');
    assert.equal(driftCheck?.status, 'warn');
    assert.match(driftCheck?.summary || '', /family-bot\/agy\(copied-file\)/);
    assert.match(driftCheck?.summary || '', /family-bot\/codex\(broken-link\)/);

    const containerFail = spawnSync(process.execPath, [CLAWBOT_BIN, 'doctor', '--json'], {
      env: fx.cliEnv({ CLAWBOT_CONTAINER: '1' }),
      encoding: 'utf8',
    });
    assert.equal(containerFail.status, 1);
    const failReport = JSON.parse(containerFail.stdout);
    assert.equal(failReport.ok, false);
    const isolationCheck = failReport.checks.find((c) => c.id === 'container_isolation');
    assert.equal(isolationCheck?.status, 'error');

    const containerAllowed = spawnSync(process.execPath, [CLAWBOT_BIN, 'doctor', '--json'], {
      env: fx.cliEnv({ CLAWBOT_CONTAINER: '1', CLAWBOT_ALLOW_SHARED_UID: '1' }),
      encoding: 'utf8',
    });
    assert.equal(containerAllowed.status, 0);
    assert.equal(JSON.parse(containerAllowed.stdout).ok, true);
  } finally {
    await sandbox.cleanup();
  }
});

test('install_sandbox.sh plan configures clawbot-auth, SHARED_AUTH, SupplementaryGroups, 10-root.conf for admin-bot, and 1G slice for family-bot without mutating files', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    addBot({ name: 'admin-bot', ...fx.paths });
    addBot({ name: 'family-bot', ...fx.paths });

    fs.writeFileSync(fx.sandboxConfPath, 'MEM=1G\nCPU=100%\nTASKS=300\n', 'utf8');

    const planOut = execFileSync('bash', [INSTALL_SANDBOX_SH, 'plan'], {
      env: fx.cliEnv({
        REPO: fx.repoDir,
        SELF_REPO_OVERRIDE: fx.repoDir,
        CONF: fx.sandboxConfPath,
        HOMEBASE: fx.homeBaseDir,
        SHARED_AUTH: fx.sharedAuthDir,
        AUTH_GROUP: 'clawbot-auth',
        ALERT_CONF: fx.alertConfigPath,
        SYSTEMD_DIR: fx.systemdDir,
      }),
      encoding: 'utf8',
    });

    const escapedRepo = fx.repoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedSharedAuth = fx.sharedAuthDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    assert.match(planOut, /\[admin-bot\] 角色 role=admin/);
    assert.match(planOut, /\[family-bot\] 角色 role=user/);
    assert.match(planOut, /clawbot-auth/);
    assert.match(planOut, new RegExp(escapedSharedAuth));
    assert.match(planOut, /\{agy,codex,claude,gemini\}/);
    assert.match(planOut, /ro\/ 0750\/0640/);
    assert.match(planOut, /SupplementaryGroups=clawbot-auth/);
    assert.match(planOut, new RegExp(`ReadWritePaths=.*${escapedSharedAuth}`));
    assert.match(planOut, /clawbot-\{routine,forwarder,scheduler\}@admin-bot\.service\.d\/10-root\.conf/);
    assert.doesNotMatch(planOut, /clawbot-\{routine,forwarder,scheduler\}@family-bot\.service\.d\/10-root\.conf/);
    assert.doesNotMatch(planOut, /clawbot-admin-bot\.slice\.d\/10-limits\.conf/);
    assert.match(planOut, /clawbot-family-bot\.slice\.d\/10-limits\.conf/);
    assert.match(planOut, new RegExp(`InaccessiblePaths=.*-${escapedRepo}/bots/admin-bot`));
    assert.match(planOut, /Environment=CLAWBOT_MEMORY_MODE=managed/);
    assert.match(planOut, /clawbot-manager\.service/);
    assert.match(planOut, /StateDirectoryMode=0755/);
    assert.match(planOut, /clawbot-auth-sync\.\{service,path,timer\}/);
    assert.match(planOut, new RegExp(`ReadOnlyPaths=${escapedRepo}`));
    assert.match(planOut, new RegExp(`ReadWritePaths=${escapedRepo}/bots`));

    assert.deepEqual(fs.readdirSync(fx.systemdDir), []);
    assert.deepEqual(fs.readdirSync(fx.homeBaseDir), []);
    assert.equal(fs.existsSync(fx.sharedAuthDir), false);
  } finally {
    await sandbox.cleanup();
  }
});

test('auth sync consolidates credentials into one shared physical file with symlinks across all homes, and auth logout unlinks bots or purges root + shared store idempotently', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    addBot({ name: 'admin-bot', ...fx.paths });
    addBot({ name: 'family-bot', ...fx.paths });
    addBot({ name: 'linked-bot', ...fx.paths });

    const secretMarker = 'SECRET_OAUTH_PAYLOAD_DO_NOT_EXPOSE';
    const largeToken = `${secretMarker}:${'x'.repeat(90000)}`;
    const rootAgyDir = path.join(fx.rootHome, '.gemini', 'antigravity-cli');
    const rootCodexDir = path.join(fx.rootHome, '.codex');
    fs.mkdirSync(rootAgyDir, { recursive: true });
    fs.mkdirSync(rootCodexDir, { recursive: true });
    fs.writeFileSync(path.join(rootAgyDir, 'antigravity-oauth-token'), largeToken, { mode: 0o600 });
    fs.writeFileSync(path.join(rootAgyDir, 'settings.json'), '{"theme":"dark"}\n', { mode: 0o600 });
    fs.writeFileSync(path.join(rootCodexDir, 'auth.json'), `{"key":"${secretMarker}_CODEX"}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(rootCodexDir, 'config.toml'), 'model = "gpt-5"\n', { mode: 0o600 });

    const familySandboxHome = path.join(fx.homeBaseDir, 'family-bot');
    const familySystemHome = path.join(fx.systemHomeDir, 'clawbot-family-bot');
    const linkedSandboxHome = path.join(fx.homeBaseDir, 'linked-bot');
    const linkedSymlinkHome = path.join(fx.systemHomeDir, 'clawbot-linked-bot');
    fs.mkdirSync(path.join(familySandboxHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(familySystemHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(linkedSandboxHome, { recursive: true });
    fs.symlinkSync(linkedSandboxHome, linkedSymlinkHome);

    fs.writeFileSync(
      path.join(familySandboxHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'stale-copied-token-to-be-replaced',
      { mode: 0o600 },
    );
    fs.symlinkSync(
      path.join(fx.sharedAuthDir, 'agy', 'nonexistent-stale-target'),
      path.join(familySystemHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    );

    const homes = discoverHomes(fx.paths);
    assert.equal(homes.filter((h) => h.bot === 'linked-bot').length, 1);
    assert.equal(homes.filter((h) => h.bot === 'family-bot').length, 2);

    const initialList = listAuth(fx.paths);
    assert.equal(JSON.stringify(initialList).includes(secretMarker), false);
    const initialRoot = initialList.homes.find((h) => h.kind === 'root');
    assert.equal(initialRoot.slots.agy.primary.present, true);
    assert.equal(initialRoot.slots.agy.primary.linkState, 'copied-file');
    assert.equal(initialRoot.slots.agy.primary.bytesRead, MAX_CREDENTIAL_READ_BYTES);
    assert.equal(initialRoot.slots.agy.primary.truncated, true);

    execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'sync', '--brain', 'agy', '--all', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'sync', '--brain', 'codex', '--all', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );

    const canonicalAgy = path.join(fx.sharedAuthDir, 'agy', 'antigravity-oauth-token');
    const canonicalCodex = path.join(fx.sharedAuthDir, 'codex', 'auth.json');
    const canonicalSettings = path.join(fx.sharedAuthDir, 'agy', 'ro', 'settings.json');
    const canonicalToml = path.join(fx.sharedAuthDir, 'codex', 'ro', 'config.toml');

    assert.deepEqual(findRegularFilesNamed(sandbox.tmpDir, 'antigravity-oauth-token'), [canonicalAgy]);
    assert.deepEqual(findRegularFilesNamed(sandbox.tmpDir, 'auth.json'), [canonicalCodex]);
    assert.deepEqual(findRegularFilesNamed(sandbox.tmpDir, 'settings.json'), [canonicalSettings]);
    assert.deepEqual(findRegularFilesNamed(sandbox.tmpDir, 'config.toml'), [canonicalToml]);

    const expectedSharedFileMode = IS_ROOT ? '0660' : '0600';
    const expectedSharedDirMode = IS_ROOT ? '2770' : '0700';
    const expectedRoFileMode = IS_ROOT ? '0640' : '0600';
    const expectedRoDirMode = IS_ROOT ? '0750' : '0700';
    assert.equal((fs.lstatSync(canonicalAgy).mode & 0o7777).toString(8).padStart(4, '0'), expectedSharedFileMode);
    assert.equal((fs.lstatSync(canonicalCodex).mode & 0o7777).toString(8).padStart(4, '0'), expectedSharedFileMode);
    assert.equal((fs.lstatSync(canonicalSettings).mode & 0o7777).toString(8).padStart(4, '0'), expectedRoFileMode);
    assert.equal((fs.lstatSync(canonicalToml).mode & 0o7777).toString(8).padStart(4, '0'), expectedRoFileMode);
    assert.equal(
      (fs.lstatSync(path.join(fx.sharedAuthDir, 'agy')).mode & 0o7777).toString(8).padStart(4, '0'),
      expectedSharedDirMode,
    );
    assert.equal(
      (fs.lstatSync(path.join(fx.sharedAuthDir, 'agy', 'ro')).mode & 0o7777).toString(8).padStart(4, '0'),
      expectedRoDirMode,
    );
    assert.equal(
      (fs.lstatSync(path.join(fx.sharedAuthDir, 'codex', 'ro')).mode & 0o7777).toString(8).padStart(4, '0'),
      expectedRoDirMode,
    );

    const allHomeDirs = [
      fx.rootHome,
      familySandboxHome,
      familySystemHome,
      linkedSandboxHome,
      linkedSymlinkHome,
    ];
    for (const homeDir of allHomeDirs) {
      const agySlot = path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      const codexSlot = path.join(homeDir, '.codex', 'auth.json');
      assert.equal(fs.lstatSync(agySlot).isSymbolicLink(), true);
      assert.equal(fs.lstatSync(codexSlot).isSymbolicLink(), true);
      assert.equal(fs.realpathSync(agySlot), fs.realpathSync(canonicalAgy));
      assert.equal(fs.realpathSync(codexSlot), fs.realpathSync(canonicalCodex));
    }

    const syncedList = listAuth(fx.paths);
    assert.equal(syncedList.sharedStore.path, fx.sharedAuthDir);
    assert.equal(syncedList.sharedStore.slots.agy.primary.present, true);
    assert.equal(syncedList.sharedStore.slots.codex.primary.present, true);
    for (const home of syncedList.homes) {
      assert.equal(home.slots.agy.primary.linkState, 'shared-link');
      assert.equal(home.slots.codex.primary.linkState, 'shared-link');
      assert.equal(home.slots.agy.primary.fingerprint, syncedList.sharedStore.slots.agy.primary.fingerprint);
      assert.equal(home.slots.codex.primary.fingerprint, syncedList.sharedStore.slots.codex.primary.fingerprint);
    }

    const postSyncDoctor = runDoctor({ ...fx.paths, envPath: fx.cliEnv().PATH });
    assert.equal(postSyncDoctor.checks.find((c) => c.id === 'shared-auth-drift')?.status, 'ok');

    const fallbackNoGroup = syncAuth({
      brain: 'codex',
      bot: 'family-bot',
      ...fx.paths,
      groupLookup: () => null,
    });
    assert.equal(fallbackNoGroup.sharedFiles.codex[0].modeOctal, '0600');

    const rootCodexSlot = path.join(fx.rootHome, '.codex', 'auth.json');
    fs.unlinkSync(rootCodexSlot);
    const refreshedRootCodex = '{"key":"REFRESHED_FROM_ROOT_LOGIN"}\n';
    fs.writeFileSync(rootCodexSlot, refreshedRootCodex, { mode: 0o600 });
    const futureTime = new Date(Date.now() + 10000);
    fs.utimesSync(rootCodexSlot, futureTime, futureTime);

    syncAuth({
      brain: 'codex',
      all: true,
      ...fx.paths,
    });
    assert.equal(fs.lstatSync(rootCodexSlot).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(canonicalCodex, 'utf8'), refreshedRootCodex);
    assert.deepEqual(findRegularFilesNamed(sandbox.tmpDir, 'auth.json'), [canonicalCodex]);

    const externalFromHome = path.join(sandbox.tmpDir, 'external-source-home');
    fs.mkdirSync(path.join(externalFromHome, '.codex'), { recursive: true });
    const importedCodex = '{"key":"IMPORTED_FROM_EXPLICIT_HOME"}\n';
    fs.writeFileSync(path.join(externalFromHome, '.codex', 'auth.json'), importedCodex, { mode: 0o600 });

    execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'sync', '--brain', 'codex', '--all', '--from', externalFromHome, '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    assert.equal(fs.readFileSync(canonicalCodex, 'utf8'), importedCodex);
    assert.equal(fs.readFileSync(path.join(familySandboxHome, '.codex', 'auth.json'), 'utf8'), importedCodex);
    assert.deepEqual(
      findRegularFilesNamed(sandbox.tmpDir, 'auth.json').sort(),
      [canonicalCodex, path.join(externalFromHome, '.codex', 'auth.json')].sort(),
    );
    fs.rmSync(externalFromHome, { recursive: true, force: true });

    const botsOnlyLogoutRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'logout', '--brain', 'agy', '--all', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const botsOnlyLogout = JSON.parse(botsOnlyLogoutRaw);
    assert.equal(botsOnlyLogout.removedFiles.length, 3);
    assert.equal(fs.existsSync(canonicalAgy), true);
    assert.equal(
      fs.lstatSync(path.join(fx.rootHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')).isSymbolicLink(),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(fx.rootHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
      true,
    );
    for (const botHome of [familySandboxHome, familySystemHome, linkedSandboxHome]) {
      const slot = path.join(botHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      assert.throws(() => fs.lstatSync(slot), { code: 'ENOENT' });
    }

    execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'sync', '--brain', 'agy', '--all', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );

    const procCheck = logoutAuth({
      brain: 'agy',
      bot: 'linked-bot',
      ...fx.paths,
      procScanner: ({ matchers }) => [
        { pid: 42424, uid: 1001, matcher: matchers[1], command: 'language_server_linux_x64', home: linkedSandboxHome },
      ],
    });
    assert.equal(procCheck.removedFiles.length, 1);
    assert.equal(procCheck.lingeringProcesses.length, 1);
    assert.equal(procCheck.lingeringProcesses[0].matcher, 'language_server');

    const fullLogoutRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'logout', '--brain', 'agy', '--all', '--include-root', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const fullLogout = JSON.parse(fullLogoutRaw);
    assert.equal(fullLogout.removedFiles.length, 4);

    const secondFullLogoutRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'logout', '--brain', 'agy', '--all', '--include-root', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const secondFullLogout = JSON.parse(secondFullLogoutRaw);
    assert.equal(secondFullLogout.removedFiles.length, 0);
    assert.equal(secondFullLogout.alreadyAbsent.length >= 5, true);

    assert.deepEqual(findEntriesNamed(sandbox.tmpDir, 'antigravity-oauth-token'), []);
    assert.deepEqual(findRegularFilesNamed(sandbox.tmpDir, 'auth.json'), [canonicalCodex]);

    const postLogoutListText = execFileSync(process.execPath, [CLAWBOT_BIN, 'auth', 'list'], {
      env: fx.cliEnv(),
      encoding: 'utf8',
    });
    assert.doesNotMatch(postLogoutListText, /agy=PRESENT/);
    assert.match(postLogoutListText, /agy=NONE/);
    assert.match(postLogoutListText, /codex=PRESENT/);
  } finally {
    await sandbox.cleanup();
  }
});

test('auth sync and install_sandbox.sh idempotently migrate legacy outer companion config symlinks into ro/ 0750/0640 and initialize all four brain directories', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    addBot({ name: 'admin-bot', ...fx.paths });
    addBot({ name: 'family-bot', ...fx.paths });
    addBot({ name: 'second-bot', ...fx.paths });

    const legacyAgyDir = path.join(fx.sharedAuthDir, 'agy');
    fs.mkdirSync(legacyAgyDir, { recursive: true });
    const legacyToken = path.join(legacyAgyDir, 'antigravity-oauth-token');
    const legacyOuterSettings = path.join(legacyAgyDir, 'settings.json');
    fs.writeFileSync(legacyToken, '{"oauth":"tok-v1"}\n', { mode: 0o660 });
    fs.writeFileSync(legacyOuterSettings, '{"theme":"legacy-outer"}\n', { mode: 0o660 });

    for (const homeDir of [
      fx.rootHome,
      path.join(fx.homeBaseDir, 'family-bot'),
      path.join(fx.homeBaseDir, 'second-bot'),
    ]) {
      const slotDir = path.join(homeDir, '.gemini', 'antigravity-cli');
      fs.mkdirSync(slotDir, { recursive: true });
      fs.symlinkSync(legacyToken, path.join(slotDir, 'antigravity-oauth-token'));
      fs.symlinkSync(legacyOuterSettings, path.join(slotDir, 'settings.json'));
    }

    const preMigrationDoctor = runDoctor({ ...fx.paths, envPath: fx.cliEnv().PATH });
    assert.equal(preMigrationDoctor.checks.find((c) => c.id === 'shared-auth-drift')?.status, 'warn');

    syncAuth({ brain: 'agy', bot: 'family-bot', ...fx.paths });

    const migratedRoSettings = path.join(fx.sharedAuthDir, 'agy', 'ro', 'settings.json');
    assert.equal(fs.existsSync(migratedRoSettings), true);
    assert.equal(fs.existsSync(legacyOuterSettings), false);
    assert.equal(fs.readFileSync(migratedRoSettings, 'utf8'), '{"theme":"legacy-outer"}\n');

    for (const homeDir of [
      fx.rootHome,
      path.join(fx.homeBaseDir, 'family-bot'),
      path.join(fx.homeBaseDir, 'second-bot'),
    ]) {
      const settingsLink = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
      assert.equal(fs.lstatSync(settingsLink).isSymbolicLink(), true);
      assert.equal(fs.realpathSync(settingsLink), fs.realpathSync(migratedRoSettings));
    }

    syncAuth({ brain: 'agy', all: true, ...fx.paths });
    const postMigrationDoctor = runDoctor({ ...fx.paths, envPath: fx.cliEnv().PATH });
    assert.equal(postMigrationDoctor.checks.find((c) => c.id === 'shared-auth-drift')?.status, 'ok');

    if (IS_ROOT) {
      const shShared = path.join(sandbox.tmpDir, 'sh-shared-auth');
      const shRootHome = path.join(sandbox.tmpDir, 'sh-root-home');
      const shHomeBase = path.join(sandbox.tmpDir, 'sh-homebase');
      fs.mkdirSync(path.join(shShared, 'agy'), { recursive: true });
      fs.mkdirSync(path.join(shRootHome, '.gemini', 'antigravity-cli'), { recursive: true });
      fs.mkdirSync(path.join(shRootHome, '.codex'), { recursive: true });
      fs.mkdirSync(path.join(shHomeBase, 'family-bot', '.gemini', 'antigravity-cli'), { recursive: true });

      const shLegacyTok = path.join(shShared, 'agy', 'antigravity-oauth-token');
      const shLegacyCfg = path.join(shShared, 'agy', 'settings.json');
      fs.writeFileSync(shLegacyTok, '{"oauth":"sh-1"}\n', { mode: 0o660 });
      fs.writeFileSync(shLegacyCfg, '{"theme":"sh-legacy"}\n', { mode: 0o660 });
      fs.symlinkSync(shLegacyTok, path.join(shRootHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
      fs.symlinkSync(shLegacyCfg, path.join(shRootHome, '.gemini', 'antigravity-cli', 'settings.json'));
      fs.symlinkSync(shLegacyCfg, path.join(shHomeBase, 'family-bot', '.gemini', 'antigravity-cli', 'settings.json'));
      fs.writeFileSync(path.join(shRootHome, '.codex', 'auth.json'), '{"k":"c-1"}\n', { mode: 0o600 });
      fs.writeFileSync(path.join(shRootHome, '.codex', 'config.toml'), 'model = "gpt-5"\n', { mode: 0o600 });

      execFileSync(
        'bash',
        [
          '-c',
          `eval "$(sed '/^case "\\$MODE" in/,$d' "$1")"
consolidate_all_brains_auth
link_all_brains_to_home root "$HOMEBASE/family-bot"`,
          'bash',
          INSTALL_SANDBOX_SH,
        ],
        {
          env: fx.cliEnv({
            REPO: fx.repoDir,
            SELF_REPO_OVERRIDE: fx.repoDir,
            AGY_FROM: shRootHome,
            HOMEBASE: shHomeBase,
            SHARED_AUTH: shShared,
            AUTH_GROUP: 'root',
            ALERT_CONF: fx.alertConfigPath,
            SYSTEMD_DIR: fx.systemdDir,
          }),
          stdio: 'pipe',
        },
      );

      for (const brainId of ['agy', 'codex', 'claude', 'gemini']) {
        assert.equal(
          (fs.lstatSync(path.join(shShared, brainId)).mode & 0o7777).toString(8).padStart(4, '0'),
          '2770',
        );
        assert.equal(
          (fs.lstatSync(path.join(shShared, brainId, 'ro')).mode & 0o7777).toString(8).padStart(4, '0'),
          '0750',
        );
      }
      assert.equal(fs.existsSync(shLegacyCfg), false);
      assert.equal(
        (fs.lstatSync(path.join(shShared, 'agy', 'ro', 'settings.json')).mode & 0o7777).toString(8).padStart(4, '0'),
        '0640',
      );
      assert.equal(
        (fs.lstatSync(path.join(shShared, 'codex', 'ro', 'config.toml')).mode & 0o7777).toString(8).padStart(4, '0'),
        '0640',
      );
      assert.equal(
        fs.realpathSync(path.join(shHomeBase, 'family-bot', '.gemini', 'antigravity-cli', 'settings.json')),
        fs.realpathSync(path.join(shShared, 'agy', 'ro', 'settings.json')),
      );
      assert.equal(
        fs.realpathSync(path.join(shHomeBase, 'family-bot', '.codex', 'config.toml')),
        fs.realpathSync(path.join(shShared, 'codex', 'ro', 'config.toml')),
      );
    }
  } finally {
    await sandbox.cleanup();
  }
});

test('auth list/sync/logout and install_sandbox.sh support agy 1.5.32 unified token + session alongside legacy token upgrade', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    addBot({ name: 'admin-bot', ...fx.paths });
    addBot({ name: 'bot-a', ...fx.paths });
    addBot({ name: 'bot-b', ...fx.paths });

    const rootAgyDir = path.join(fx.rootHome, '.gemini', 'antigravity-cli');
    const botAHome = path.join(fx.homeBaseDir, 'bot-a');
    const botBHome = path.join(fx.homeBaseDir, 'bot-b');
    fs.mkdirSync(rootAgyDir, { recursive: true });
    fs.mkdirSync(path.join(botAHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(botBHome, '.gemini', 'antigravity-cli'), { recursive: true });

    fs.writeFileSync(path.join(rootAgyDir, 'antigravity-oauth-token'), '{"id_token_email":"old@example.com"}\n', { mode: 0o600 });
    fs.writeFileSync(path.join(rootAgyDir, 'settings.json'), '{"model":"Gemini 4 Hydrogen (High)"}\n', { mode: 0o600 });

    syncAuth({ brain: 'agy', all: true, ...fx.paths });
    assert.equal(fs.existsSync(path.join(fx.sharedAuthDir, 'agy', 'antigravity-oauth-token')), true);

    const unifiedToken = '{"id_token_email":"new@example.com","unified":true}\n';
    fs.unlinkSync(path.join(rootAgyDir, 'antigravity-oauth-token'));
    fs.writeFileSync(path.join(rootAgyDir, 'antigravity-oauth-token-unified'), unifiedToken, { mode: 0o600 });
    fs.writeFileSync(path.join(rootAgyDir, 'antigravity-oauth-token-unified-session'), '', { mode: 0o600 });

    const preUpgradeList = listAuth(fx.paths);
    const rootPre = preUpgradeList.homes.find((h) => h.kind === 'root');
    assert.equal(rootPre.slots.agy.primary.present, true);
    assert.equal(path.basename(rootPre.slots.agy.primary.path), 'antigravity-oauth-token-unified');
    assert.equal(rootPre.slots.agy.primary.linkState, 'copied-file');

    syncAuth({ brain: 'agy', bot: 'bot-a', ...fx.paths });

    const canonicalUnified = path.join(fx.sharedAuthDir, 'agy', 'antigravity-oauth-token-unified');
    const canonicalSession = path.join(fx.sharedAuthDir, 'agy', 'antigravity-oauth-token-unified-session');
    const canonicalSettings = path.join(fx.sharedAuthDir, 'agy', 'ro', 'settings.json');
    const oldLegacyShared = path.join(fx.sharedAuthDir, 'agy', 'antigravity-oauth-token');

    assert.equal(fs.existsSync(canonicalUnified), true);
    assert.equal(fs.existsSync(canonicalSession), true);
    assert.equal(fs.existsSync(canonicalSettings), true);
    assert.equal(fs.existsSync(oldLegacyShared), false);
    assert.equal(fs.readFileSync(canonicalUnified, 'utf8'), unifiedToken);

    const expectedWritableMode = IS_ROOT ? '0660' : '0600';
    const expectedRoMode = IS_ROOT ? '0640' : '0600';
    assert.equal((fs.lstatSync(canonicalUnified).mode & 0o7777).toString(8).padStart(4, '0'), expectedWritableMode);
    assert.equal((fs.lstatSync(canonicalSession).mode & 0o7777).toString(8).padStart(4, '0'), expectedWritableMode);
    assert.equal((fs.lstatSync(canonicalSettings).mode & 0o7777).toString(8).padStart(4, '0'), expectedRoMode);

    for (const h of [fx.rootHome, botAHome, botBHome]) {
      const unifiedLink = path.join(h, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
      const sessionLink = path.join(h, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session');
      const legacySlot = path.join(h, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      assert.equal(fs.lstatSync(unifiedLink).isSymbolicLink(), true);
      assert.equal(fs.realpathSync(unifiedLink), fs.realpathSync(canonicalUnified));
      assert.equal(fs.lstatSync(sessionLink).isSymbolicLink(), true);
      assert.equal(fs.realpathSync(sessionLink), fs.realpathSync(canonicalSession));
      assert.throws(() => fs.lstatSync(legacySlot), { code: 'ENOENT' });
    }

    const postSyncList = listAuth(fx.paths);
    assert.equal(postSyncList.sharedStore.slots.agy.primary.present, true);
    assert.equal(path.basename(postSyncList.sharedStore.slots.agy.primary.path), 'antigravity-oauth-token-unified');
    for (const home of postSyncList.homes) {
      assert.equal(home.slots.agy.primary.linkState, 'shared-link');
      assert.equal(home.slots.agy.primary.fingerprint, postSyncList.sharedStore.slots.agy.primary.fingerprint);
    }

    const postDoctor = runDoctor({ ...fx.paths, envPath: fx.cliEnv().PATH });
    assert.equal(postDoctor.checks.find((c) => c.id === 'shared-auth-drift')?.status, 'ok');

    const fullLogout = logoutAuth({ brain: 'agy', all: true, includeRoot: true, ...fx.paths });
    assert.equal(fullLogout.removedFiles.length, 8);
    assert.deepEqual(findEntriesNamed(sandbox.tmpDir, 'antigravity-oauth-token-unified'), []);
    assert.deepEqual(findEntriesNamed(sandbox.tmpDir, 'antigravity-oauth-token-unified-session'), []);
    assert.deepEqual(findEntriesNamed(sandbox.tmpDir, 'antigravity-oauth-token'), []);

    const secondLogout = logoutAuth({ brain: 'agy', all: true, includeRoot: true, ...fx.paths });
    assert.equal(secondLogout.removedFiles.length, 0);
    assert.equal(secondLogout.alreadyAbsent.length >= 4, true);

    if (IS_ROOT) {
      const shShared = path.join(sandbox.tmpDir, 'sh-unified-shared');
      const shRootHome = path.join(sandbox.tmpDir, 'sh-unified-root');
      const shHomeBase = path.join(sandbox.tmpDir, 'sh-unified-homebase');
      fs.mkdirSync(path.join(shRootHome, '.gemini', 'antigravity-cli'), { recursive: true });
      fs.mkdirSync(path.join(shHomeBase, 'bot-a', '.gemini', 'antigravity-cli'), { recursive: true });
      fs.writeFileSync(path.join(shRootHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), unifiedToken, { mode: 0o600 });
      fs.writeFileSync(path.join(shRootHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session'), '', { mode: 0o600 });
      fs.writeFileSync(path.join(shRootHome, '.gemini', 'antigravity-cli', 'settings.json'), '{"model":"Gemini 4 Hydrogen (High)"}\n', { mode: 0o600 });

      execFileSync(
        'bash',
        [
          '-c',
          `eval "$(sed '/^case "\\$MODE" in/,$d' "$1")"
consolidate_all_brains_auth
link_all_brains_to_home root "$HOMEBASE/bot-a"`,
          'bash',
          INSTALL_SANDBOX_SH,
        ],
        {
          env: fx.cliEnv({
            REPO: fx.repoDir,
            SELF_REPO_OVERRIDE: fx.repoDir,
            AGY_FROM: shRootHome,
            HOMEBASE: shHomeBase,
            SHARED_AUTH: shShared,
            AUTH_GROUP: 'root',
            ALERT_CONF: fx.alertConfigPath,
            SYSTEMD_DIR: fx.systemdDir,
          }),
          stdio: 'pipe',
        },
      );

      assert.equal(
        fs.realpathSync(path.join(shHomeBase, 'bot-a', '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')),
        fs.realpathSync(path.join(shShared, 'agy', 'antigravity-oauth-token-unified')),
      );
      assert.equal(
        fs.realpathSync(path.join(shHomeBase, 'bot-a', '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session')),
        fs.realpathSync(path.join(shShared, 'agy', 'antigravity-oauth-token-unified-session')),
      );
      assert.equal(
        (fs.lstatSync(path.join(shShared, 'agy', 'antigravity-oauth-token-unified')).mode & 0o7777).toString(8).padStart(4, '0'),
        '0660',
      );
      assert.equal(
        (fs.lstatSync(path.join(shShared, 'agy', 'antigravity-oauth-token-unified-session')).mode & 0o7777).toString(8).padStart(4, '0'),
        '0660',
      );
      assert.equal(
        (fs.lstatSync(path.join(shShared, 'agy', 'ro', 'settings.json')).mode & 0o7777).toString(8).padStart(4, '0'),
        '0640',
      );
    }
  } finally {
    await sandbox.cleanup();
  }
});

test('clawbot-auth-sync.py heals agy unified+session drift, promotes rotated Codex refresh_token, rejects cross-account swaps, and install_sandbox.sh emits StateDirectoryMode=0755 and directory watchers', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    addBot({ name: 'admin-bot', ...fx.paths });
    addBot({ name: 'family-bot', ...fx.paths });

    const renderedUnits = execFileSync(
      'bash',
      [
        '-c',
        `script_path="$1"
set -- plan
eval "$(sed '/^case "\\$MODE" in/,$d' "$script_path")"
echo "===MANAGER==="
manager_unit_text
echo "===SYNC_SERVICE==="
auth_sync_service_text
echo "===SYNC_PATH==="
auth_sync_path_text
echo "===SYNC_TIMER==="
auth_sync_timer_text`,
        'bash',
        INSTALL_SANDBOX_SH,
      ],
      {
        env: fx.cliEnv({
          REPO: fx.repoDir,
          SELF_REPO_OVERRIDE: fx.repoDir,
          AGY_FROM: fx.rootHome,
          HOMEBASE: fx.homeBaseDir,
          SHARED_AUTH: fx.sharedAuthDir,
          AUTH_GROUP: IS_ROOT ? 'root' : 'clawbot-auth',
          ALERT_CONF: fx.alertConfigPath,
          SYSTEMD_DIR: fx.systemdDir,
        }),
        encoding: 'utf8',
      },
    );
    assert.match(renderedUnits, /StateDirectoryMode=0755/);
    assert.doesNotMatch(renderedUnits, /StateDirectoryMode=0700/);
    assert.match(renderedUnits, /StartLimitIntervalSec=0/);
    assert.match(renderedUnits, /UMask=0077/);
    assert.match(renderedUnits, new RegExp(`CLAWBOT_ALERT_CONFIG=${fx.alertConfigPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(renderedUnits, new RegExp(`CLAWBOT_SYSTEMD_DIR=${fx.systemdDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(renderedUnits, /clawbot-auth-sync\.py/);
    assert.match(renderedUnits, new RegExp(`PathChanged=${fx.sharedAuthDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/agy`));
    assert.match(renderedUnits, new RegExp(`PathChanged=${fx.rootHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.gemini/antigravity-cli`));
    assert.match(renderedUnits, new RegExp(`PathChanged=${fx.homeBaseDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/family-bot/\\.gemini/antigravity-cli`));
    assert.match(renderedUnits, new RegExp(`PathChanged=${fx.homeBaseDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/family-bot/\\.codex`));

    const syncEnv = fx.cliEnv({
      CLAWBOT_REPO_DIR: REPO_ROOT,
      CLAWBOT_BOTS_DIR: fx.botsDir,
      CLAWBOT_NODE_BIN: process.execPath,
    });
    const runSyncScript = () => execFileSync('python3', [AUTH_SYNC_PY], { env: syncEnv, encoding: 'utf8' });

    const rootAgyDir = path.join(fx.rootHome, '.gemini', 'antigravity-cli');
    const familyHome = path.join(fx.homeBaseDir, 'family-bot');
    const familyAgyDir = path.join(familyHome, '.gemini', 'antigravity-cli');
    const rootCodexDir = path.join(fx.rootHome, '.codex');
    const familyCodexDir = path.join(familyHome, '.codex');
    fs.mkdirSync(rootAgyDir, { recursive: true });
    fs.mkdirSync(familyAgyDir, { recursive: true });
    fs.mkdirSync(rootCodexDir, { recursive: true });
    fs.mkdirSync(familyCodexDir, { recursive: true });

    const agyV1 = JSON.stringify({
      id_token_email: 'user@example.com',
      unified: true,
      token: { access_token: 'agy-at-1', refresh_token: 'agy-rt-1', expiry: '2026-12-16T10:00:00Z' },
    });
    const codexV1 = JSON.stringify({
      last_refresh: '2026-12-16T10:00:00Z',
      tokens: { account_id: 'acct-001', access_token: 'cx-at-1', refresh_token: 'cx-rt-1' },
    });
    fs.writeFileSync(path.join(rootAgyDir, 'antigravity-oauth-token-unified'), agyV1, { mode: 0o600 });
    fs.writeFileSync(path.join(rootAgyDir, 'antigravity-oauth-token-unified-session'), '', { mode: 0o600 });
    fs.writeFileSync(path.join(rootCodexDir, 'auth.json'), codexV1, { mode: 0o600 });

    runSyncScript();

    const sharedAgy = path.join(fx.sharedAuthDir, 'agy', 'antigravity-oauth-token-unified');
    const sharedSess = path.join(fx.sharedAuthDir, 'agy', 'antigravity-oauth-token-unified-session');
    const sharedCodex = path.join(fx.sharedAuthDir, 'codex', 'auth.json');
    assert.equal(fs.lstatSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified-session')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(familyCodexDir, 'auth.json')).isSymbolicLink(), true);

    assert.equal(runSyncScript().trim(), '');

    const agyV2 = JSON.stringify({
      id_token_email: 'user@example.com',
      unified: true,
      token: { access_token: 'agy-at-2', refresh_token: 'agy-rt-1', expiry: '2026-12-16T20:00:00+08:00' },
    });
    fs.unlinkSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified'));
    fs.writeFileSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified'), agyV2, { mode: 0o600 });
    fs.unlinkSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified-session'));
    fs.writeFileSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified-session'), '', { mode: 0o600 });

    const codexRotated = JSON.stringify({
      last_refresh: '2026-12-16T12:00:00Z',
      tokens: { account_id: 'acct-001', access_token: 'cx-at-2', refresh_token: 'cx-rt-rotated-2' },
    });
    fs.unlinkSync(path.join(familyCodexDir, 'auth.json'));
    fs.writeFileSync(path.join(familyCodexDir, 'auth.json'), codexRotated, { mode: 0o600 });
    fs.chmodSync(sharedCodex, 0o644);
    fs.chmodSync(sharedSess, 0o644);

    const healOut = runSyncScript();
    assert.match(healOut, /agy heal:.*promoted=True/);
    assert.match(healOut, /family-bot:antigravity-oauth-token-unified-session/);
    assert.match(healOut, /codex heal:.*promoted=True/);

    assert.equal(JSON.parse(fs.readFileSync(sharedAgy, 'utf8')).token.access_token, 'agy-at-2');
    assert.equal(JSON.parse(fs.readFileSync(sharedCodex, 'utf8')).tokens.refresh_token, 'cx-rt-rotated-2');
    assert.equal(fs.lstatSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified-session')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(familyCodexDir, 'auth.json')).isSymbolicLink(), true);
    const expectedSharedMode = IS_ROOT ? '0660' : '0600';
    assert.equal((fs.lstatSync(sharedCodex).mode & 0o7777).toString(8).padStart(4, '0'), expectedSharedMode);
    assert.equal((fs.lstatSync(sharedSess).mode & 0o7777).toString(8).padStart(4, '0'), expectedSharedMode);

    const nullTsCodex = JSON.stringify({
      last_refresh: null,
      tokens: { account_id: 'acct-001', access_token: 'cx-null', refresh_token: 'cx-null-rt' },
    });
    fs.unlinkSync(path.join(familyCodexDir, 'auth.json'));
    fs.writeFileSync(path.join(familyCodexDir, 'auth.json'), nullTsCodex, { mode: 0o600 });

    const agyCrossAcct = JSON.stringify({
      id_token_email: 'other@example.com',
      unified: true,
      token: { access_token: 'agy-bad', refresh_token: 'agy-rt-1', expiry: '2026-12-17T00:00:00Z' },
    });
    fs.unlinkSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified'));
    fs.writeFileSync(path.join(familyAgyDir, 'antigravity-oauth-token-unified'), agyCrossAcct, { mode: 0o600 });

    const escapeDir = path.join(sandbox.tmpDir, 'outside-target');
    const escapeBotHome = path.join(fx.homeBaseDir, 'escape-bot');
    fs.mkdirSync(escapeDir, { recursive: true });
    fs.mkdirSync(escapeBotHome, { recursive: true });
    fs.writeFileSync(path.join(escapeDir, 'auth.json'), 'sentinel-untouched', { mode: 0o600 });
    fs.symlinkSync(escapeDir, path.join(escapeBotHome, '.codex'));

    runSyncScript();
    assert.equal(JSON.parse(fs.readFileSync(sharedCodex, 'utf8')).tokens.refresh_token, 'cx-rt-rotated-2');
    assert.equal(JSON.parse(fs.readFileSync(sharedAgy, 'utf8')).token.access_token, 'agy-at-2');
    assert.equal(fs.lstatSync(path.join(escapeDir, 'auth.json')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(escapeDir, 'auth.json'), 'utf8'), 'sentinel-untouched');

    const hijackCodex = JSON.stringify({
      last_refresh: '2026-12-16T18:00:00Z',
      tokens: { account_id: 'acct-hijack', access_token: 'cx-bad', refresh_token: 'cx-bad-rt' },
    });
    fs.unlinkSync(path.join(familyCodexDir, 'auth.json'));
    fs.writeFileSync(path.join(familyCodexDir, 'auth.json'), hijackCodex, { mode: 0o600 });
    runSyncScript();
    assert.equal(JSON.parse(fs.readFileSync(sharedCodex, 'utf8')).tokens.account_id, 'acct-001');
    assert.equal(fs.lstatSync(path.join(familyCodexDir, 'auth.json')).isSymbolicLink(), true);
  } finally {
    await sandbox.cleanup();
  }
});

test('runDoctor enforces root ownership of config.json when running as uid 0', async () => {
  const sandbox = createSandboxEnv();
  try {
    const fx = createFixtureLayout(sandbox);
    const family = addBot({ name: 'family-bot', role: 'user', ...fx.paths });
    fs.chmodSync(family.configPath, 0o640);

    if (IS_ROOT) {
      const initialAsRoot = runDoctor({
        ...fx.paths,
        uid: 0,
        isContainer: false,
        envPath: fx.cliEnv().PATH,
      });
      assert.equal(initialAsRoot.ok, true);
      assert.equal(initialAsRoot.checks.find((c) => c.id === 'config_permissions')?.status, 'ok');

      fs.chownSync(family.configPath, 65534, 65534);
      fs.chmodSync(family.configPath, 0o640);
    }

    const nonRootUid = fs.statSync(family.configPath).uid;
    assert.notEqual(nonRootUid, 0);

    const flaggedAsRoot = runDoctor({
      ...fx.paths,
      uid: 0,
      isContainer: false,
      envPath: fx.cliEnv().PATH,
    });
    assert.equal(flaggedAsRoot.ok, false);
    const permCheck = flaggedAsRoot.checks.find((c) => c.id === 'config_permissions');
    assert.equal(permCheck?.status, 'error');
    assert.match(permCheck?.summary || '', new RegExp(`family-bot\\(uid=${nonRootUid},mode=0640\\)`));
    assert.deepEqual(permCheck?.detail, [`family-bot(uid=${nonRootUid},mode=0640)`]);

    const allowedAsNonRoot = runDoctor({
      ...fx.paths,
      uid: nonRootUid,
      isContainer: false,
      envPath: fx.cliEnv().PATH,
    });
    assert.equal(allowedAsNonRoot.ok, true);
    assert.equal(allowedAsNonRoot.checks.find((c) => c.id === 'config_permissions')?.status, 'ok');

    fs.chmodSync(family.configPath, 0o644);
    const badModeAsNonRoot = runDoctor({
      ...fx.paths,
      uid: nonRootUid,
      isContainer: false,
      envPath: fx.cliEnv().PATH,
    });
    assert.equal(badModeAsNonRoot.ok, false);
    const badModeCheck = badModeAsNonRoot.checks.find((c) => c.id === 'config_permissions');
    assert.equal(badModeCheck?.status, 'error');
    assert.deepEqual(badModeCheck?.detail, ['family-bot(0644)']);
    fs.chmodSync(family.configPath, 0o640);

    if (IS_ROOT) {
      fs.chownSync(family.configPath, 0, 0);
      fs.chmodSync(family.configPath, 0o640);

      const restoredAsRoot = runDoctor({
        ...fx.paths,
        uid: 0,
        isContainer: false,
        envPath: fx.cliEnv().PATH,
      });
      assert.equal(restoredAsRoot.ok, true);
      const restoredCheck = restoredAsRoot.checks.find((c) => c.id === 'config_permissions');
      assert.equal(restoredCheck?.status, 'ok');
      assert.deepEqual(restoredCheck?.detail, []);
    }
  } finally {
    await sandbox.cleanup();
  }
});
