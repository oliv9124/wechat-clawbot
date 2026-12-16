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
  getStatus,
  listAuth,
  logoutAuth,
  runDoctor,
  syncAuth,
} from '../core/auth_admin.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLAWBOT_BIN = path.join(REPO_ROOT, 'bin', 'clawbot.js');
const NEW_BOT_SH = path.join(REPO_ROOT, 'scripts', 'new_bot.sh');
const INSTALL_SANDBOX_SH = path.join(REPO_ROOT, 'deploy', 'sandbox', 'install_sandbox.sh');

function createFixtureLayout(sandbox) {
  const repoDir = path.join(sandbox.tmpDir, 'repo');
  const botsDir = path.join(repoDir, 'bots');
  const starterDir = path.join(botsDir, 'starter-bot');
  const alertConfigPath = path.join(sandbox.tmpDir, 'etc-clawbot', 'alert.json');
  const rootHome = path.join(sandbox.tmpDir, 'root-home');
  const homeBaseDir = path.join(sandbox.tmpDir, 'var-lib-clawbot-home');
  const systemHomeDir = path.join(sandbox.tmpDir, 'system-home');
  const systemdDir = path.join(sandbox.tmpDir, 'etc-systemd-system');
  const sandboxConfPath = path.join(sandbox.tmpDir, 'etc-clawbot', 'sandbox.conf');

  fs.mkdirSync(starterDir, { recursive: true });
  fs.mkdirSync(rootHome, { recursive: true });
  fs.mkdirSync(homeBaseDir, { recursive: true });
  fs.mkdirSync(systemHomeDir, { recursive: true });
  fs.mkdirSync(systemdDir, { recursive: true });

  const realStarter = path.join(REPO_ROOT, 'bots', 'starter-bot');
  for (const entry of fs.readdirSync(realStarter)) {
    if (entry === 'config.json') continue;
    fs.copyFileSync(path.join(realStarter, entry), path.join(starterDir, entry));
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
    paths: {
      repoDir,
      botsDir,
      alertConfigPath,
      rootHome,
      homeBaseDir,
      systemHomeDir,
      systemdDir,
    },
    cliEnv,
  };
}

function findFilesNamed(rootDir, targetName, acc = []) {
  if (!fs.existsSync(rootDir)) return acc;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      findFilesNamed(fullPath, targetName, acc);
    } else if (entry.isFile() && entry.name === targetName) {
      acc.push(fullPath);
    }
  }
  return acc;
}

test('addBot defaults first bot to admin with owner_bot, subsequent bots to user with 0640 config, and stays idempotent', async () => {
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
    assert.deepEqual(first.allowedBrains, ['agy', 'codex']);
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

    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const locked = addBot({
        name: 'family-bot',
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
    assert.equal(fs.existsSync(path.join(first.botDir, 'topics.json')), true);

    const adminCfgAfter = JSON.parse(fs.readFileSync(first.configPath, 'utf8'));
    assert.equal(adminCfgAfter.webhook_key, adminCfgBefore.webhook_key);
    assert.equal(adminCfgAfter.bot_token, 'wx-bot-tok-2');
    assert.equal(adminCfgAfter.authorized_user_id, 'wx_user_001');

    execFileSync('bash', [NEW_BOT_SH, 'guest-bot', '18895', '--role', 'user', '--allow-brains', 'agy'], {
      env: fx.cliEnv(),
      stdio: 'pipe',
    });
    const guestCfg = JSON.parse(fs.readFileSync(path.join(fx.botsDir, 'guest-bot', 'config.json'), 'utf8'));
    assert.equal(guestCfg.port, 18895);
    assert.equal(guestCfg.role, 'user');
    assert.deepEqual(guestCfg.allowed_brains, ['agy']);
  } finally {
    await sandbox.cleanup();
  }
});

test('getStatus and runDoctor report roles, systemd isolation modes, and reject mixed-role shared-UID containers', async () => {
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

test('install_sandbox.sh plan assigns 10-root.conf only to admin-bot and 1G slice + InaccessiblePaths + manager to family-bot without mutating files', async () => {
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
        ALERT_CONF: fx.alertConfigPath,
        SYSTEMD_DIR: fx.systemdDir,
      }),
      encoding: 'utf8',
    });

    assert.match(planOut, /\[admin-bot\] 角色 role=admin/);
    assert.match(planOut, /\[family-bot\] 角色 role=user/);
    assert.match(planOut, /clawbot-\{routine,forwarder,scheduler\}@admin-bot\.service\.d\/10-root\.conf/);
    assert.doesNotMatch(planOut, /clawbot-\{routine,forwarder,scheduler\}@family-bot\.service\.d\/10-root\.conf/);
    assert.doesNotMatch(planOut, /clawbot-admin-bot\.slice\.d\/10-limits\.conf/);
    assert.match(planOut, /clawbot-family-bot\.slice\.d\/10-limits\.conf/);
    assert.match(planOut, new RegExp(`InaccessiblePaths=.*-${fx.repoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/bots/admin-bot`));
    assert.match(planOut, /Environment=CLAWBOT_MEMORY_MODE=managed/);
    assert.match(planOut, /clawbot-manager\.service/);
    assert.match(planOut, new RegExp(`ReadOnlyPaths=${fx.repoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(planOut, new RegExp(`ReadWritePaths=${fx.repoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/bots`));

    assert.deepEqual(fs.readdirSync(fx.systemdDir), []);
    assert.deepEqual(fs.readdirSync(fx.homeBaseDir), []);
  } finally {
    await sandbox.cleanup();
  }
});

test('auth list masks >64KB tokens, auth sync enforces codex role gating, and auth logout is idempotent across sandbox and system homes', async () => {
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
    fs.mkdirSync(familySandboxHome, { recursive: true });
    fs.mkdirSync(familySystemHome, { recursive: true });
    fs.mkdirSync(linkedSandboxHome, { recursive: true });
    fs.symlinkSync(linkedSandboxHome, linkedSymlinkHome);

    const homes = discoverHomes(fx.paths);
    const linkedEntries = homes.filter((h) => h.bot === 'linked-bot');
    assert.equal(linkedEntries.length, 1);
    assert.equal(linkedEntries[0].paths.length, 2);
    const familyEntries = homes.filter((h) => h.bot === 'family-bot');
    assert.equal(familyEntries.length, 2);

    const initialList = listAuth(fx.paths);
    const serializedList = JSON.stringify(initialList);
    assert.equal(serializedList.includes(secretMarker), false);
    const rootEntry = initialList.homes.find((h) => h.kind === 'root');
    assert.equal(rootEntry.slots.agy.primary.present, true);
    assert.equal(rootEntry.slots.agy.primary.bytesRead, MAX_CREDENTIAL_READ_BYTES);
    assert.equal(rootEntry.slots.agy.primary.truncated, true);

    const agySync = syncAuth({
      brain: 'agy',
      all: true,
      ...fx.paths,
    });
    assert.equal(agySync.synced.some((s) => s.bot === 'family-bot'), true);
    assert.equal(
      fs.existsSync(path.join(familySandboxHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(familySystemHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
      true,
    );

    const codexGated = syncAuth({
      brain: 'codex',
      all: true,
      ...fx.paths,
    });
    assert.equal(
      codexGated.skipped.some((s) => s.bot === 'family-bot' && s.reason === 'brain-not-allowed'),
      true,
    );
    assert.equal(fs.existsSync(path.join(familySandboxHome, '.codex', 'auth.json')), false);

    const codexForced = syncAuth({
      brain: 'codex',
      all: true,
      forceAllRoles: true,
      ...fx.paths,
    });
    assert.equal(codexForced.synced.some((s) => s.bot === 'family-bot'), true);
    assert.equal(fs.existsSync(path.join(familySandboxHome, '.codex', 'auth.json')), true);
    assert.equal(fs.existsSync(path.join(familySystemHome, '.codex', 'auth.json')), true);
    assert.equal(fs.existsSync(path.join(linkedSandboxHome, '.codex', 'auth.json')), true);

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

    const firstLogoutRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'logout', '--brain', 'agy', '--all', '--include-root', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const firstLogout = JSON.parse(firstLogoutRaw);
    assert.equal(firstLogout.removedFiles.length, 3);

    const secondLogoutRaw = execFileSync(
      process.execPath,
      [CLAWBOT_BIN, 'auth', 'logout', '--brain', 'agy', '--all', '--include-root', '--json'],
      { env: fx.cliEnv(), encoding: 'utf8' },
    );
    const secondLogout = JSON.parse(secondLogoutRaw);
    assert.equal(secondLogout.removedFiles.length, 0);
    assert.equal(secondLogout.alreadyAbsent.length >= 4, true);

    const remainingAgyTokens = findFilesNamed(sandbox.tmpDir, 'antigravity-oauth-token');
    assert.deepEqual(remainingAgyTokens, []);

    const remainingCodexTokens = findFilesNamed(sandbox.tmpDir, 'auth.json');
    assert.equal(remainingCodexTokens.length, 4);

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
