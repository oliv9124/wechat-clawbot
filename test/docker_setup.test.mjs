import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';
import { addBot } from '../core/auth_admin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ENTRYPOINT_PATH = path.join(REPO_ROOT, 'scripts', 'docker-entrypoint.sh');
const CLAWBOT_BIN = path.join(REPO_ROOT, 'bin', 'clawbot.js');
const HTTP_PREFIX = ['http:', ''].join('/') + '/';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForCondition(fn, { timeoutMs = 10000, intervalMs = 40, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function findLockPaths(rootDir, found = []) {
  if (!fs.existsSync(rootDir)) return found;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.name === '.lock' || entry.name.endsWith('.lock')) {
      found.push(fullPath);
    }
    if (entry.isDirectory()) {
      findLockPaths(fullPath, found);
    }
  }
  return found;
}

function createIsolatedPaths(sb) {
  const botsDir = path.join(sb.tmpDir, 'bots');
  const alertConfigPath = path.join(sb.tmpDir, 'alert.json');
  const rootHome = path.join(sb.tmpDir, 'home');
  const homeBaseDir = path.join(sb.tmpDir, 'sandbox-homes');
  const systemHomeDir = path.join(sb.tmpDir, 'system-homes');
  const systemdDir = path.join(sb.tmpDir, 'systemd');
  const sharedAuthDir = path.join(sb.tmpDir, 'shared-auth');
  fs.rmSync(botsDir, { recursive: true, force: true });
  for (const dir of [botsDir, rootHome, homeBaseDir, systemHomeDir, systemdDir, sharedAuthDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return {
    botsDir,
    alertConfigPath,
    rootHome,
    homeBaseDir,
    systemHomeDir,
    systemdDir,
    sharedAuthDir,
    env(extra = {}) {
      return sb.env({
        HOME: rootHome,
        CLAWBOT_REPO_DIR: REPO_ROOT,
        CLAWBOT_BOTS_DIR: botsDir,
        CLAWBOT_ALERT_CONFIG: alertConfigPath,
        CLAWBOT_ROOT_HOME: rootHome,
        CLAWBOT_HOMEBASE: homeBaseDir,
        CLAWBOT_SYSTEM_HOME: systemHomeDir,
        CLAWBOT_SYSTEMD_DIR: systemdDir,
        CLAWBOT_SHARED_AUTH_DIR: sharedAuthDir,
        CLAWBOT_CONTAINER: '1',
        ...extra,
      });
    },
  };
}

function startMockIlinkServer() {
  const getupdatesCalls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      if (req.url === '/ilink/bot/getupdates') {
        getupdatesCalls.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: 'cursor-docker-test-1' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ret: 0 }));
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `${HTTP_PREFIX}127.0.0.1:${port}`,
        getupdatesCalls,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('docker-entrypoint refuses mixed-role shared UID without override, blocks second bot bootstrap in shared dir, and passes custom commands through', async () => {
  const sb = createSandboxEnv();
  try {
    const fx = createIsolatedPaths(sb);
    const adminPort = await getFreePort();
    const familyPort = await getFreePort();

    addBot({
      name: 'admin-bot',
      role: 'admin',
      port: adminPort,
      repoDir: REPO_ROOT,
      botsDir: fx.botsDir,
      alertConfigPath: fx.alertConfigPath,
      rootHome: fx.rootHome,
      homeBaseDir: fx.homeBaseDir,
      systemHomeDir: fx.systemHomeDir,
      systemdDir: fx.systemdDir,
      sharedAuthDir: fx.sharedAuthDir,
    });

    const prospectiveRefusal = spawnSync('bash', [ENTRYPOINT_PATH], {
      env: fx.env({ BOT_NAME: 'family-bot', BOT_ROLE: 'user' }),
      encoding: 'utf8',
    });
    assert.equal(prospectiveRefusal.status, 1);
    assert.match(prospectiveRefusal.stderr, /mixed admin\/user roles/);
    assert.equal(fs.existsSync(path.join(fx.botsDir, 'family-bot', 'config.json')), false);

    addBot({
      name: 'family-bot',
      role: 'user',
      port: familyPort,
      repoDir: REPO_ROOT,
      botsDir: fx.botsDir,
      alertConfigPath: fx.alertConfigPath,
      rootHome: fx.rootHome,
      homeBaseDir: fx.homeBaseDir,
      systemHomeDir: fx.systemHomeDir,
      systemdDir: fx.systemdDir,
      sharedAuthDir: fx.sharedAuthDir,
    });

    const refused = spawnSync('bash', [ENTRYPOINT_PATH], {
      env: fx.env({ BOT_NAME: 'admin-bot' }),
      encoding: 'utf8',
    });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /mixed admin\/user roles/);
    assert.match(refused.stderr, /CLAWBOT_ALLOW_SHARED_UID=1/);

    const passthrough = spawnSync('bash', [ENTRYPOINT_PATH, process.execPath, CLAWBOT_BIN, 'status', '--json'], {
      env: fx.env({ BOT_NAME: 'admin-bot' }),
      encoding: 'utf8',
    });
    assert.equal(passthrough.status, 0);
    const statusReport = JSON.parse(passthrough.stdout);
    assert.deepEqual(statusReport.bots.map((b) => b.name), ['admin-bot', 'family-bot']);

    let overrideProc = null;
    let overrideLogs = '';
    try {
      overrideProc = spawn('bash', [ENTRYPOINT_PATH], {
        env: fx.env({
          BOT_NAME: 'admin-bot',
          CLAWBOT_ALLOW_SHARED_UID: '1',
          CLAWBOT_LOGIN_POLL_SEC: '1',
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      overrideProc.stdout.on('data', (d) => { overrideLogs += d.toString('utf8'); });
      overrideProc.stderr.on('data', (d) => { overrideLogs += d.toString('utf8'); });

      await waitForCondition(
        async () => {
          try {
            const res = await fetch(`${HTTP_PREFIX}127.0.0.1:${adminPort}/health`);
            return res.status === 200;
          } catch {
            return false;
          }
        },
        { label: `override /health 200 (${overrideLogs})` },
      );

      assert.match(overrideLogs, /CLAWBOT_ALLOW_SHARED_UID=1/);

      const stopStarted = Date.now();
      const closed = await new Promise((resolve) => {
        overrideProc.once('close', (code, signal) => resolve({ code, signal }));
        overrideProc.kill('SIGTERM');
      });
      const stopElapsedMs = Date.now() - stopStarted;
      overrideProc = null;

      assert.equal(closed.code, 0);
      assert.ok(stopElapsedMs < 3000, `Expected SIGTERM exit under 3000ms, got ${stopElapsedMs}ms`);
      assert.deepEqual(findLockPaths(fx.botsDir), []);
    } finally {
      if (overrideProc && overrideProc.exitCode === null) {
        overrideProc.kill('SIGKILL');
      }
    }
  } finally {
    await sb.cleanup();
  }
});

test('docker-entrypoint auto-bootstraps single bot, serves /health, writes scheduler heartbeat, starts forwarder on login, and exits 0 cleanly on SIGTERM', async () => {
  const sb = createSandboxEnv();
  const mockIlink = await startMockIlinkServer();
  let supervisorProc = null;
  let logs = '';

  try {
    const fx = createIsolatedPaths(sb);
    const botPort = await getFreePort();
    const botDir = path.join(fx.botsDir, 'starter-bot');
    const configPath = path.join(botDir, 'config.json');
    const schedulerStatePath = path.join(botDir, 'data', 'state', 'scheduler.json');

    assert.equal(fs.existsSync(configPath), false);

    supervisorProc = spawn('bash', [ENTRYPOINT_PATH], {
      env: fx.env({
        BOT_NAME: 'starter-bot',
        BOT_PORT: String(botPort),
        CLAWBOT_LOGIN_POLL_SEC: '1',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    supervisorProc.stdout.on('data', (d) => { logs += d.toString('utf8'); });
    supervisorProc.stderr.on('data', (d) => { logs += d.toString('utf8'); });

    await waitForCondition(
      async () => {
        if (!fs.existsSync(configPath) || !fs.existsSync(schedulerStatePath)) {
          return false;
        }
        try {
          const res = await fetch(`${HTTP_PREFIX}127.0.0.1:${botPort}/health`);
          return res.status === 200;
        } catch {
          return false;
        }
      },
      { label: `single-bot bootstrap, /health 200, and scheduler.json (${logs})` },
    );

    const bootstrappedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(bootstrappedCfg.port, botPort);
    assert.equal(bootstrappedCfg.role, 'admin');

    const schedulerState = JSON.parse(fs.readFileSync(schedulerStatePath, 'utf8'));
    assert.equal(typeof schedulerState.heartbeat_at, 'number');
    assert.ok(schedulerState.heartbeat_at > 0);
    assert.equal(mockIlink.getupdatesCalls.length, 0);

    const loggedInCfg = {
      ...bootstrappedCfg,
      base_url: mockIlink.baseUrl,
      bot_token: 'wx-doc-tok',
      authorized_user_id: 'wx_user_docker_001',
    };
    fs.writeFileSync(configPath, `${JSON.stringify(loggedInCfg, null, 2)}\n`, { mode: 0o600 });

    await waitForCondition(
      () => mockIlink.getupdatesCalls.length >= 1,
      { timeoutMs: 6000, label: `wechat_forwarder auto-start after login (${logs})` },
    );
    assert.equal(mockIlink.getupdatesCalls[0].headers.authorization, 'Bearer wx-doc-tok');

    const stopStarted = Date.now();
    const closed = await new Promise((resolve) => {
      supervisorProc.once('close', (code, signal) => resolve({ code, signal }));
      supervisorProc.kill('SIGTERM');
    });
    const stopElapsedMs = Date.now() - stopStarted;
    supervisorProc = null;

    assert.equal(closed.code, 0);
    assert.ok(stopElapsedMs < 3000, `Expected SIGTERM exit under 3000ms, got ${stopElapsedMs}ms`);
    assert.deepEqual(findLockPaths(sb.tmpDir), []);
  } finally {
    if (supervisorProc && supervisorProc.exitCode === null) {
      supervisorProc.kill('SIGKILL');
    }
    await mockIlink.close();
    await sb.cleanup();
  }
});

test('Dockerfile, docker-compose.yml, and .dockerignore enforce non-root uid 1000 and per-bot volume isolation', () => {
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const compose = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const dockerignore = fs.readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf8');

  assert.match(dockerfile, /FROM node:22-bookworm-slim AS base/);
  assert.match(dockerfile, /FROM base AS test/);
  assert.match(dockerfile, /FROM base AS production/);
  assert.match(dockerfile, /USER clawbot/);
  assert.match(dockerfile, /HEALTHCHECK /);
  assert.match(dockerfile, /ENTRYPOINT \["\/app\/scripts\/docker-entrypoint\.sh"\]/);

  const activeComposeLines = compose
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  assert.ok(
    activeComposeLines.some((line) =>
      line.includes('./bots/${BOT_NAME:-starter-bot}:/app/bots/${BOT_NAME:-starter-bot}'),
    ),
  );
  assert.ok(
    activeComposeLines.some((line) =>
      line.includes('./homes/${BOT_NAME:-starter-bot}:/home/clawbot'),
    ),
  );
  assert.ok(
    activeComposeLines.some((line) =>
      line.includes('./shared-auth:/var/lib/clawbot/auth'),
    ),
  );
  assert.equal(
    activeComposeLines.some((line) => /^\-\s*\.\/bots:\/app\/bots(\s|:|$)/.test(line)),
    false,
  );

  assert.match(dockerignore, /^\.git$/m);
  assert.match(dockerignore, /^bots\/\*$/m);
  assert.match(dockerignore, /^!bots\/starter-bot\/$/m);
  assert.match(dockerignore, /^bots\/starter-bot\/config\.json$/m);
  assert.match(dockerignore, /^alert\.json$/m);
});
