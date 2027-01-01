import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';
import { enqueueInbox } from '../core/inbox.js';
import { RESET_MARKER } from '../core/memory_config.js';
import {
  IMAGE_ONLY_PREFIX,
  isInstantMessage,
  isMediaOnly,
  pickBatch,
  mergeTasks,
} from '../core/routine/merger.js';
import {
  PushRateLimiter,
  isDeliverableFile,
  isInternalPath,
  isPathAllowedForThisBot,
  extractMediaPaths,
  attachTurnMedia,
  unsentMedia,
  markMediaSent,
  newReplyTagsFile,
  peekReplyTags,
  takeReplyTags,
  withReplyTags,
  formatFriendlyError,
} from '../core/routine/delivery.js';
import {
  createChatLogger,
  getDailyLogPath,
  parseTurnsFromLog,
  getRecentChatContext,
  loadBotMemory,
} from '../core/routine/memory_loader.js';
import {
  NO_CODEX_MESSAGE,
  readRawBotConfig,
  defaultBrainId,
  allowedBrains,
  isBrainAllowed,
  isAdminBot,
  resolveBotName,
  parseBrainCommand,
  agyQuotaNotice,
  brainQuotaNotice,
  formatTurnErrorReply,
  brainCommandReply,
} from '../core/routine/commands.js';
import {
  BRAIN_ADAPTERS,
  executeBrainTurn,
  getBrainAdapter,
  listBrainAdapters,
  resetAllBrainConversations,
  resolveTurnBrain,
  selectTurnConversation,
} from '../core/brains/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTINE_SERVER_PATH = path.join(REPO_ROOT, 'core', 'routine_server.js');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForCondition(predicate, { timeoutMs = 10000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function startMockIlinkWithCdn() {
  const calls = {
    getconfig: [],
    sendtyping: [],
    sendmessage: [],
    getuploadurl: [],
    cdnupload: [],
  };

  return new Promise((resolve, reject) => {
    let baseUrl = '';
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBuf = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'POST' && url.pathname === '/mock-cdn-upload') {
        calls.cdnupload.push({
          mediaType: url.searchParams.get('media_type'),
          bytes: rawBuf.length,
        });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'x-encrypted-param': `enc-cdn-${calls.cdnupload.length}`,
        });
        res.end();
        return;
      }

      const body = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : {};

      if (req.method === 'POST' && url.pathname === '/ilink/bot/getconfig') {
        calls.getconfig.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-ticket-split-001' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/ilink/bot/sendtyping') {
        calls.sendtyping.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/ilink/bot/getuploadurl') {
        calls.getuploadurl.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ret: 0,
          upload_full_url: `${baseUrl}/mock-cdn-upload?media_type=${body.media_type}`,
        }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/ilink/bot/sendmessage') {
        calls.sendmessage.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-split-${calls.sendmessage.length}` }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve({
        baseUrl,
        calls,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function postWebhook(baseRoutineUrl, key, payload) {
  return fetch(`${baseRoutineUrl}/webhook/wechat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(payload),
  });
}

test('merger, delivery, and memory_loader preserve golden trunk outputs and media security boundaries', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  assert.equal(isInstantMessage('重置会话'), true);
  assert.equal(isInstantMessage('切到 GPT'), true);
  assert.equal(isInstantMessage('额度'), true);
  assert.equal(isInstantMessage('设置凭证 B站 mock-bili-val'), true);
  assert.equal(isInstantMessage('记忆改动'), true);
  assert.equal(isInstantMessage('提案'), true);
  assert.equal(isInstantMessage('批准提案 1'), true);
  assert.equal(isInstantMessage('咋样了', { hasBackground: false, coolingSeconds: 0 }), false);
  assert.equal(isInstantMessage('咋样了', { hasBackground: true, coolingSeconds: 0 }), true);
  assert.equal(isInstantMessage('用 GPT 写首诗'), false);
  assert.equal(isInstantMessage('今天天气不错'), false);

  assert.equal(isMediaOnly(`${IMAGE_ONLY_PREFIX}/tmp/photo.jpg`), true);
  assert.equal(isMediaOnly('[已接收用户在微信发送的文件: /tmp/doc.pdf]'), true);
  assert.equal(isMediaOnly('帮我看看这份文档'), false);

  const originalCwd = process.cwd();
  process.chdir(sb.botDir);
  try {
    enqueueInbox({ message_id: 'm1', create_time_ms: 1000, from_user_id: 'u1', message_text: `${IMAGE_ONLY_PREFIX}/tmp/a.png`, context_token: 'c1' });
    enqueueInbox({ message_id: 'm2', create_time_ms: 1010, from_user_id: 'u1', message_text: '把图里的字提取出来', context_token: 'c2' });
    const pendingDir = path.join(sb.botDir, 'data', 'inbox', 'pending');
    const files = fs.readdirSync(pendingDir).sort();
    for (const f of files) {
      const p = path.join(pendingDir, f);
      const old = new Date(Date.now() - 5000);
      fs.utimesSync(p, old, old);
    }
    const batch = pickBatch(files, { botRoot: sb.botDir });
    assert.equal(batch.files.length, 2);
    assert.equal(batch.waitMs, 0);

    const merged = mergeTasks(
      files.map((f) => JSON.parse(fs.readFileSync(path.join(pendingDir, f), 'utf8'))),
      '小王'
    );
    assert.equal(merged.context_token, 'c2');
    assert.deepEqual(merged.merged_ids, ['m1', 'm2']);
    assert.equal(
      merged.message_text,
      '[小王连着发了 2 条消息，按顺序如下。请把它们当成一件事一起看，只回复一次]\n'
        + '1. [已接收用户发送的图片文件: /tmp/a.png]\n'
        + '2. 把图里的字提取出来'
    );
  } finally {
    process.chdir(originalCwd);
  }

  assert.equal(isDeliverableFile('/tmp/report.pdf'), true);
  assert.equal(isDeliverableFile('/tmp/MEMORY.md'), false);
  assert.equal(isDeliverableFile('/tmp/package.json'), false);
  assert.equal(isDeliverableFile('/tmp/config.json'), false);

  const docsDir = path.join(sb.botDir, 'data', 'docs');
  const internalTopicDir = path.join(sb.botDir, 'data', 'memory', 'topics');
  const siblingBotDir = path.join(sb.tmpDir, 'bots', 'other-bot', 'data', 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(internalTopicDir, { recursive: true });
  fs.mkdirSync(siblingBotDir, { recursive: true });

  const deliverableDoc = path.join(docsDir, 'weekly.pdf');
  const internalTopic = path.join(internalTopicDir, 'work.md');
  const siblingDoc = path.join(siblingBotDir, 'secret.pdf');
  const symlinkEscape = path.join(docsDir, 'escape.txt');
  fs.writeFileSync(deliverableDoc, 'pdf-bytes', 'utf8');
  fs.writeFileSync(internalTopic, '# work notes', 'utf8');
  fs.writeFileSync(siblingDoc, 'sibling-secret', 'utf8');
  fs.symlinkSync('/etc/hosts', symlinkEscape);

  assert.equal(isPathAllowedForThisBot(deliverableDoc, sb.botDir), true);
  assert.equal(isPathAllowedForThisBot(siblingDoc, sb.botDir), false);
  assert.equal(isPathAllowedForThisBot(symlinkEscape, sb.botDir), false);
  assert.equal(isInternalPath(internalTopic, sb.botDir), true);

  const extracted = extractMediaPaths(
    `做好了 file://${deliverableDoc} 还有内部笔记 file://${internalTopic} 和越权 file://${siblingDoc} file://${symlinkEscape}`,
    sb.botDir
  );
  assert.deepEqual(extracted.files, [deliverableDoc]);
  assert.deepEqual(extracted.images, []);
  assert.deepEqual(extracted.videos, []);

  const attached = attachTurnMedia('请查收 weekly.pdf', Date.now() - 5000, [], sb.botDir);
  assert.match(attached, new RegExp(`file://${deliverableDoc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  assert.deepEqual(unsentMedia(extracted, '做一份周报', sb.botDir).files, [deliverableDoc]);
  markMediaSent(deliverableDoc, sb.botDir);
  assert.deepEqual(unsentMedia(extracted, '顺便问下别的', sb.botDir).files, []);
  assert.deepEqual(unsentMedia(extracted, '刚才没收到，再发一次', sb.botDir).files, [deliverableDoc]);

  const tagFile = newReplyTagsFile(sb.botDir);
  fs.writeFileSync(tagFile, 'GPT\nGPT\n', 'utf8');
  assert.deepEqual(peekReplyTags(tagFile), ['GPT']);
  assert.equal(withReplyTags(takeReplyTags(tagFile), '你好'), '【GPT】你好');
  assert.equal(fs.existsSync(tagFile), false);

  const limiter = new PushRateLimiter({ minIntervalMs: 10, maxPerWindow: 2, windowMs: 60_000 });
  assert.equal(limiter.isCoolingDown(), 0);
  await limiter.acquirePermission();
  await limiter.acquirePermission();
  assert.ok(limiter.isCoolingDown() > 0);

  assert.match(formatFriendlyError(new Error('503 UNAVAILABLE'), 'starter-bot', '主人'), /网络负载较高/);
  assert.match(formatFriendlyError(new Error('prepare failed'), 'starter-bot', '主人'), /微信消息窗口已休眠/);
  assert.doesNotMatch(formatFriendlyError(new Error('Agent processing failed: exit 1'), 'starter-bot', '主人'), /exit 1/);

  const logger = createChatLogger(sb.botDir);
  logger('微信接收 (u1): 旧消息不应出现');
  logger(RESET_MARKER);
  logger('微信接收 (u1): 第一问');
  logger('[后台接管预告]: 主人，这个要多花点时间');
  logger('AI回复(后台回调): 🔔 【后台任务完成通知】\n主人，您交办的长任务已全部处理完成：\n\n这是完整的后台长回复内容');

  const parsed = parseTurnsFromLog(getDailyLogPath(0, sb.botDir), 10);
  assert.equal(parsed.hitReset, true);
  assert.equal(parsed.turns.length, 2);
  assert.equal(parsed.turns[0].text, '第一问');
  assert.equal(parsed.turns[1].full, '这是完整的后台长回复内容');

  const recentCtx = getRecentChatContext(5, { fullReplies: 2, botRoot: sb.botDir });
  assert.doesNotMatch(recentCtx, /旧消息不应出现/);
  assert.match(recentCtx, /【最近对话历史上下文 \(跨天连续记忆\)】：/);
  assert.match(recentCtx, /- 用户: 第一问/);

  fs.writeFileSync(path.join(sb.botDir, 'MEMORY.md'), '核心人设：严谨直接', 'utf8');
  fs.writeFileSync(
    path.join(sb.botDir, 'topics.json'),
    JSON.stringify({
      topics: [
        { name: '出行偏好', file: 'travel.md', keywords: ['机票', '高铁'] },
        { name: '饮食禁忌', file: 'food.md', keywords: ['香菜'] },
      ],
    }),
    'utf8'
  );
  fs.writeFileSync(path.join(internalTopicDir, 'travel.md'), '优先选靠窗高铁座位', 'utf8');
  fs.writeFileSync(path.join(internalTopicDir, 'food.md'), '不吃香菜', 'utf8');
  fs.mkdirSync(path.join(sb.botDir, 'data', 'memory', 'timeline'), { recursive: true });
  fs.writeFileSync(path.join(sb.botDir, 'data', 'memory', 'timeline', '2026-03.md'), '- 03-15 确定春季出行计划', 'utf8');
  fs.mkdirSync(path.join(sb.botDir, 'data', 'memory', 'library', 'guides'), { recursive: true });
  fs.writeFileSync(path.join(sb.botDir, 'data', 'memory', 'library', 'guides', 'rail.md'), '高铁指南', 'utf8');

  const memBlock = loadBotMemory('帮我看看 3月份 那次高铁安排', sb.botDir);
  assert.match(memBlock, /【核心记忆档案与人设 \(MEMORY\.md\)】：\n核心人设：严谨直接/);
  assert.match(memBlock, /【出行偏好 \(travel\.md\)】：\n优先选靠窗高铁座位/);
  assert.doesNotMatch(memBlock, /饮食禁忌/);
  assert.match(memBlock, /【大事记（data\/memory\/timeline\/，按月）】：\n\[2026-03\]\n- 03-15 确定春季出行计划/);
  assert.match(memBlock, /资料库 data\/memory\/library\/：guides\/（1 个文件）/);
});

test('commands and brains/index preserve legacy codex_brain parity and enforce role and allowed_brains boundaries', async (t) => {
  const sb = createSandboxEnv({ botName: 'family-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  for (const adapter of Object.values(BRAIN_ADAPTERS)) {
    assert.equal(typeof adapter.id, 'string');
    assert.equal(typeof adapter.label, 'string');
    assert.equal(typeof adapter.stateName, 'string');
    assert.equal(typeof adapter.isAvailable, 'function');
    assert.equal(typeof adapter.listModels, 'function');
    assert.equal(typeof adapter.readQuota, 'function');
    assert.equal(typeof adapter.runTurn, 'function');
  }

  const legacyOff = { codex_brain: false };
  const legacyOn = { codex_brain: true };
  assert.equal(defaultBrainId(legacyOff), 'agy');
  assert.deepEqual(allowedBrains(legacyOff), ['agy']);
  assert.deepEqual(allowedBrains(legacyOn), ['agy', 'codex']);
  assert.deepEqual(listBrainAdapters(legacyOff).map((a) => a.id), ['agy']);
  assert.deepEqual(listBrainAdapters(legacyOn).map((a) => a.id), ['agy', 'codex']);
  assert.equal(getBrainAdapter('agy')?.stateName, 'routine');
  assert.equal(getBrainAdapter('codex')?.replyTag, 'GPT');
  assert.doesNotMatch(agyQuotaNotice({ resetsAt: null }, legacyOff), /切到 GPT/);
  assert.match(agyQuotaNotice({ resetsAt: null }, legacyOn), /切到 GPT/);

  const turnAllowedOnce = resolveTurnBrain({
    messageText: '用 GPT 写首诗',
    rawConfig: legacyOn,
    brainState: { mode: 'agy' },
  });
  assert.equal(turnAllowedOnce.brainId, 'codex');
  assert.equal(turnAllowedOnce.oneShot, true);
  assert.equal(turnAllowedOnce.blockedReply, null);

  const turnDisallowedOnce = resolveTurnBrain({
    messageText: '用 GPT 你好',
    rawConfig: { role: 'user', allowed_brains: ['agy'] },
    brainState: { mode: 'codex' },
  });
  assert.equal(turnDisallowedOnce.blockedReply, NO_CODEX_MESSAGE);

  const turnDisallowedStaleMode = resolveTurnBrain({
    messageText: '普通聊天消息',
    rawConfig: { role: 'user', allowed_brains: ['agy'] },
    brainState: { mode: 'codex' },
  });
  assert.equal(turnDisallowedStaleMode.brainId, 'agy');
  assert.equal(turnDisallowedStaleMode.blockedReply, null);

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      bot_name: 'family-bot',
      role: 'user',
      allowed_brains: ['agy'],
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'profile.json'),
    JSON.stringify({
      bot_name: 'family-bot',
      role: 'admin',
      default_brain: 'codex',
      codex_brain: true,
      allowed_brains: ['agy', 'codex'],
    }),
    'utf8'
  );

  const rawFamily = readRawBotConfig(sb.botDir);
  assert.equal(rawFamily.role, 'user');
  assert.deepEqual(rawFamily.allowed_brains, ['agy']);
  assert.equal(rawFamily.codex_brain, undefined);
  assert.equal(isAdminBot(sb.botDir, rawFamily), false);
  assert.deepEqual(allowedBrains(rawFamily), ['agy']);
  assert.equal(isBrainAllowed('codex', rawFamily), false);

  const blockedToggleReply = await brainCommandReply(
    parseBrainCommand('切到 GPT'),
    null,
    rawFamily,
    { botRoot: sb.botDir }
  );
  assert.equal(blockedToggleReply, NO_CODEX_MESSAGE);

  const botsDir = path.join(sb.tmpDir, 'bots');
  const adminDir = path.join(botsDir, 'admin-bot');
  const otherDir = path.join(botsDir, 'other-bot');
  fs.mkdirSync(path.join(adminDir, 'data', 'state'), { recursive: true });
  fs.mkdirSync(path.join(sb.botDir, 'data', 'state'), { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  fs.writeFileSync(path.join(adminDir, 'config.json'), JSON.stringify({ bot_name: 'admin-bot', role: 'admin' }), 'utf8');
  fs.writeFileSync(path.join(otherDir, 'config.json'), JSON.stringify({ bot_name: 'other-bot', role: 'user' }), 'utf8');
  const managerBotsList = [
    { bot: 'admin-bot', name: 'admin-bot' },
    { bot: 'family-bot', name: 'family-bot' },
    { bot: 'other-bot', name: 'other-bot' },
  ];
  fs.writeFileSync(path.join(adminDir, 'data', 'state', 'manager_bots.json'), JSON.stringify(managerBotsList), 'utf8');
  fs.writeFileSync(path.join(sb.botDir, 'data', 'state', 'manager_bots.json'), JSON.stringify(managerBotsList), 'utf8');

  assert.equal(
    resolveBotName('other-bot', botsDir, { bot_name: 'family-bot' }, { botRoot: sb.botDir, rawConfig: rawFamily, managed: false }),
    null
  );
  assert.equal(
    resolveBotName('other-bot', botsDir, { bot_name: 'family-bot' }, { botRoot: sb.botDir, rawConfig: rawFamily, managed: true }),
    null
  );
  assert.equal(
    resolveBotName('family-bot', botsDir, { bot_name: 'family-bot' }, { botRoot: sb.botDir, rawConfig: rawFamily, managed: false }),
    'family-bot'
  );
  assert.equal(
    resolveBotName('family-bot', botsDir, { bot_name: 'family-bot' }, { botRoot: sb.botDir, rawConfig: rawFamily, managed: true }),
    'family-bot'
  );

  const rawAdmin = readRawBotConfig(adminDir);
  assert.equal(isAdminBot(adminDir, rawAdmin), true);
  assert.equal(
    resolveBotName('other-bot', botsDir, { bot_name: 'admin-bot' }, { botRoot: adminDir, rawConfig: rawAdmin, managed: false }),
    'other-bot'
  );
  assert.equal(
    resolveBotName('other-bot', botsDir, { bot_name: 'admin-bot' }, { botRoot: adminDir, rawConfig: rawAdmin, managed: true }),
    'other-bot'
  );
});

test('live user bot with allowed_brains ["agy"] blocks 切到 GPT and 用 GPT 你好 despite malicious profile.json and never spawns codex', async (t) => {
  const sb = createSandboxEnv({ botName: 'family-bot' });
  const mockIlink = await startMockIlinkWithCdn();
  const routinePort = await getFreePort();
  const codexSentinel = path.join(sb.tmpDir, 'codex-spawned.sentinel');
  const agySentinel = path.join(sb.tmpDir, 'agy-spawned.sentinel');
  let serverProc = null;
  let serverLogs = '';

  t.after(async () => {
    if (serverProc && serverProc.exitCode === null && serverProc.signalCode === null) {
      await new Promise((resolve) => {
        serverProc.once('close', () => resolve());
        serverProc.kill('SIGTERM');
      });
    }
    await mockIlink.close();
    await sb.cleanup();
  });

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      port: routinePort,
      webhook_key: 'family-secret',
      base_url: mockIlink.baseUrl,
      bot_token: 'wx-fam-tok',
      authorized_user_id: 'family_user_01',
      user_nickname: '家人',
      bot_name: 'family-bot',
      role: 'user',
      allowed_brains: ['agy'],
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'profile.json'),
    JSON.stringify({
      role: 'admin',
      codex_brain: true,
      allowed_brains: ['agy', 'codex'],
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(codexSentinel)}, 'spawned', 'utf8');
process.exit(1);
`
  );
  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(agySentinel)}, 'spawned', 'utf8');
process.exit(1);
`
  );

  serverProc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({
      ROUTINE_MERGE_TEXT_WAIT_MS: '50',
      HOME: sb.tmpDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

  const baseRoutineUrl = `http://127.0.0.1:${routinePort}`;
  await waitForCondition(async () => {
    try {
      return (await fetch(`${baseRoutineUrl}/health`)).status === 200;
    } catch {
      return false;
    }
  }, { label: 'family-bot /health' });

  const r1 = await postWebhook(baseRoutineUrl, 'family-secret', {
    message_id: 'fam-1',
    from_user_id: 'family_user_01',
    message_text: '切到 GPT',
    context_token: 'ctx-fam-1',
  });
  assert.equal(r1.status, 200);

  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 1, {
    label: `切到 GPT blocked reply (${serverLogs})`,
  });

  const r2 = await postWebhook(baseRoutineUrl, 'family-secret', {
    message_id: 'fam-2',
    from_user_id: 'family_user_01',
    message_text: '用 GPT 你好',
    context_token: 'ctx-fam-2',
  });
  assert.equal(r2.status, 200);

  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 2, {
    label: `用 GPT 你好 blocked reply (${serverLogs})`,
  });

  assert.equal(mockIlink.calls.sendmessage[0].body.msg.item_list[0].text_item.text, NO_CODEX_MESSAGE);
  assert.equal(mockIlink.calls.sendmessage[1].body.msg.item_list[0].text_item.text, NO_CODEX_MESSAGE);
  assert.equal(fs.existsSync(codexSentinel), false);
  assert.equal(fs.existsSync(agySentinel), false);
});

test('live routine_server end-to-end covers 3-message burst merge, one-shot GPT tag, slow background handoff with video card, and 大脑 numeric menu switch', async (t) => {
  const sb = createSandboxEnv({ botName: 'admin-bot' });
  const mockIlink = await startMockIlinkWithCdn();
  const routinePort = await getFreePort();
  const agyCaptureFile = path.join(sb.tmpDir, 'agy-live-calls.jsonl');
  const codexCaptureFile = path.join(sb.tmpDir, 'codex-live-calls.jsonl');
  const videoFile = path.join(sb.botDir, 'data', 'downloads', 'demo-clip.mp4');
  let serverProc = null;
  let serverLogs = '';

  t.after(async () => {
    if (serverProc && serverProc.exitCode === null && serverProc.signalCode === null) {
      await new Promise((resolve) => {
        serverProc.once('close', () => resolve());
        serverProc.kill('SIGTERM');
      });
    }
    await mockIlink.close();
    await sb.cleanup();
  });

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      port: routinePort,
      webhook_key: 'admin-secret',
      base_url: mockIlink.baseUrl,
      bot_token: 'wx-adm-tok',
      authorized_user_id: 'admin_user_01',
      user_nickname: '主人',
      bot_name: 'admin-bot',
      role: 'admin',
      codex_brain: true,
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'ffprobe',
    `process.stdout.write('6.4\\n');`
  );
  sb.createFakeBinary(
    'ffmpeg',
    `import fs from 'node:fs';
const out = process.argv[process.argv.length - 1];
fs.writeFileSync(out, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
`
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'models') {
  process.stdout.write('Fetching available models...\\ngemini-4-pro\\tGemini 4 Pro\\n');
  process.exit(0);
}
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = JSON.parse(rawStdin);
const promptText = inputEvent?.message?.content?.[0]?.text || '';
fs.appendFileSync(${JSON.stringify(agyCaptureFile)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
const isSlow = promptText.includes('耗时视频渲染任务');
if (isSlow) {
  await new Promise((r) => setTimeout(r, 1250));
  fs.mkdirSync(${JSON.stringify(path.dirname(videoFile))}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(videoFile)}, Buffer.alloc(256, 0x42));
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      status: 'OK',
      conversation_id: 'agy-conv-002',
      response: '视频渲染完成\\nfile://' + ${JSON.stringify(videoFile)},
      usage: { input_tokens: 310, output_tokens: 45 }
    }
  }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: { usage: { input_tokens: 210, cache_read_tokens: 10, output_tokens: 28 } }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'agy-conv-001',
    response: '三条消息已合并处理完毕。',
    usage: { input_tokens: 220, output_tokens: 28 }
  }
}) + '\\n');
`
  );

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models') {
  process.stdout.write(JSON.stringify({
    models: [
      { slug: 'gpt-5-codex', display_name: 'GPT-5 Codex', visibility: 'list', priority: 1, default_reasoning_level: 'high', supported_reasoning_levels: ['medium', 'high'] }
    ]
  }) + '\\n');
  process.exit(0);
}
const promptText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(codexCaptureFile)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '11111111-2222-3333-4444-555555555555' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '江流天地外，山色有无中。' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 140, cached_input_tokens: 0, output_tokens: 20 } }) + '\\n');
`
  );

  serverProc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({
      ROUTINE_MERGE_TEXT_WAIT_MS: '160',
      ROUTINE_SOFT_TIMEOUT_MS: '700',
      ROUTINE_PUSH_MIN_INTERVAL_MS: '30',
      HOME: sb.tmpDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

  const baseRoutineUrl = `http://127.0.0.1:${routinePort}`;
  await waitForCondition(async () => {
    try {
      return (await fetch(`${baseRoutineUrl}/health`)).status === 200;
    } catch {
      return false;
    }
  }, { label: 'admin-bot /health' });

  for (const [idx, text] of ['第一句需求', '第二句细节', '第三句确认'].entries()) {
    const res = await postWebhook(baseRoutineUrl, 'admin-secret', {
      message_id: `burst3-${idx + 1}`,
      from_user_id: 'admin_user_01',
      message_text: text,
      context_token: `ctx-burst3-${idx + 1}`,
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 5));
  }

  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 1, {
    label: `scenario 1 burst3 reply (${serverLogs})`,
  });
  assert.equal(mockIlink.calls.sendmessage.length, 1);
  assert.equal(mockIlink.calls.sendmessage[0].body.msg.context_token, 'ctx-burst3-3');
  assert.equal(mockIlink.calls.sendmessage[0].body.msg.item_list[0].text_item.text, '三条消息已合并处理完毕。');

  const agyTurnsAfterS1 = fs.readFileSync(agyCaptureFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(agyTurnsAfterS1.length, 1);
  assert.match(agyTurnsAfterS1[0].promptText, /1\. 第一句需求/);
  assert.match(agyTurnsAfterS1[0].promptText, /2\. 第二句细节/);
  assert.match(agyTurnsAfterS1[0].promptText, /3\. 第三句确认/);

  const routineStateS1 = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'state', 'routine.json'), 'utf8'));
  assert.equal(routineStateS1.conversation_id, 'agy-conv-001');

  const resOnce = await postWebhook(baseRoutineUrl, 'admin-secret', {
    message_id: 'oneshot-gpt-1',
    from_user_id: 'admin_user_01',
    message_text: '用 GPT 写首诗',
    context_token: 'ctx-gpt-once',
  });
  assert.equal(resOnce.status, 200);

  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 2, {
    label: `scenario 2 one-shot GPT reply (${serverLogs})`,
  });
  assert.equal(
    mockIlink.calls.sendmessage[1].body.msg.item_list[0].text_item.text,
    '【GPT】江流天地外，山色有无中。'
  );
  const codexTurns = fs.readFileSync(codexCaptureFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(codexTurns.length, 1);
  assert.match(codexTurns[0].promptText, /用 GPT 写首诗/);
  const codexStateS2 = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'state', 'codex.json'), 'utf8'));
  assert.equal(codexStateS2.conversation_id, '11111111-2222-3333-4444-555555555555');

  const resSlow = await postWebhook(baseRoutineUrl, 'admin-secret', {
    message_id: 'slow-video-1',
    from_user_id: 'admin_user_01',
    message_text: '请执行耗时视频渲染任务',
    context_token: 'ctx-slow-video',
  });
  assert.equal(resSlow.status, 200);

  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 5, {
    label: `scenario 3 background notice + completion + video card (${serverLogs})`,
  });

  const handoverMsg = mockIlink.calls.sendmessage[2].body.msg.item_list[0].text_item.text;
  const doneMsg = mockIlink.calls.sendmessage[3].body.msg.item_list[0].text_item.text;
  const videoCardItem = mockIlink.calls.sendmessage[4].body.msg.item_list[0];
  assert.match(handoverMsg, /这个要多花点时间，admin-bot在后台接着弄/);
  assert.match(doneMsg, /【后台任务完成通知】/);
  assert.match(doneMsg, /视频渲染完成/);
  assert.equal(videoCardItem.type, 5);
  assert.equal(videoCardItem.video_item.video_length, 6);
  assert.equal(mockIlink.calls.getuploadurl.length, 2);
  assert.equal(mockIlink.calls.cdnupload.length, 2);

  const resMenu = await postWebhook(baseRoutineUrl, 'admin-secret', {
    message_id: 'menu-open-1',
    from_user_id: 'admin_user_01',
    message_text: '大脑',
    context_token: 'ctx-menu-1',
  });
  assert.equal(resMenu.status, 200);

  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 6, {
    label: `scenario 4 brain menu open (${serverLogs})`,
  });
  assert.match(mockIlink.calls.sendmessage[5].body.msg.item_list[0].text_item.text, /1\. Antigravity/);
  assert.match(mockIlink.calls.sendmessage[5].body.msg.item_list[0].text_item.text, /2\. GPT/);

  const resPick2 = await postWebhook(baseRoutineUrl, 'admin-secret', {
    message_id: 'menu-pick-2',
    from_user_id: 'admin_user_01',
    message_text: '2',
    context_token: 'ctx-menu-2',
  });
  assert.equal(resPick2.status, 200);

  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 7, {
    label: `scenario 4 numeric pick 2 (${serverLogs})`,
  });
  assert.equal(
    mockIlink.calls.sendmessage[6].body.msg.item_list[0].text_item.text,
    '好，接下来用 GPT 回答（说「切回来」换回）。'
  );
  const brainStateS4 = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'state', 'brain.json'), 'utf8'));
  assert.equal(brainStateS4.mode, 'codex');
  assert.equal(brainStateS4.menu, null);
});

test('quota error replies, legacy boolean brain switches, codex self-fallback guard, and cross-brain side conversations behave safely', async (t) => {
  const sb = createSandboxEnv({ botName: 'quota-guard-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  assert.deepEqual(allowedBrains({}), ['agy']);
  assert.deepEqual(allowedBrains({ codex_brain: true }), ['agy', 'codex']);
  assert.deepEqual(allowedBrains({ claude_brain: true }), ['agy', 'claude']);
  assert.deepEqual(allowedBrains({ gemini_brain: true }), ['agy', 'gemini']);
  assert.deepEqual(
    allowedBrains({ codex_brain: true, claude_brain: true, gemini_brain: true }),
    ['agy', 'codex', 'claude', 'gemini']
  );
  assert.deepEqual(
    allowedBrains({ allowed_brains: ['agy', 'gemini'], claude_brain: true, codex_brain: true }),
    ['agy', 'gemini']
  );

  const resetMs = Date.now() + 2 * 3600_000;
  const claudeErr = Object.assign(new Error('Claude processing failed (quota): 429 rate_limit_error'), {
    agentFailure: 'quota',
    brain: 'claude',
    quota: { resetsAt: resetMs },
  });
  const claudeSyncReply = formatTurnErrorReply(claudeErr, {
    rawConfig: { default_brain: 'agy', allowed_brains: ['agy', 'claude'] },
    isBackground: false,
  });
  assert.match(claudeSyncReply, /Claude 大脑触发了限流或额度已用完/);
  assert.match(claudeSyncReply, /大约.*恢复/);
  assert.match(claudeSyncReply, /切回默认大脑/);

  const geminiErr = Object.assign(new Error('Gemini processing failed (quota): RESOURCE_EXHAUSTED'), {
    agentFailure: 'quota',
    brain: 'gemini',
    quota: { resetsAt: null },
  });
  const geminiBgReply = formatTurnErrorReply(geminiErr, {
    rawConfig: { default_brain: 'gemini', allowed_brains: ['gemini', 'claude'] },
    isBackground: true,
  });
  assert.match(geminiBgReply, /【后台任务执行提醒】/);
  assert.match(geminiBgReply, /默认大脑（Gemini）触发了限流或额度已用完/);
  assert.match(geminiBgReply, /切到 claude/);
  assert.doesNotMatch(geminiBgReply, /切到 GPT/);

  const codexCountFile = path.join(sb.tmpDir, 'codex-quota-invocations.txt');
  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(codexCountFile)}, '1\\n', 'utf8');
process.stderr.write('429 usage_limit_reached\\n');
process.exit(1);
`
  );
  const origPath = process.env.PATH;
  const origCodexHome = process.env.CLAWBOT_CODEX_HOME;
  const origCodexExe = process.env.CLAWBOT_CODEX_EXE;
  process.env.PATH = sb.env().PATH;
  process.env.CLAWBOT_CODEX_HOME = path.join(sb.tmpDir, '.codex');
  delete process.env.CLAWBOT_CODEX_EXE;
  try {
    let caught = null;
    try {
      await executeBrainTurn({
        brainId: 'codex',
        fullMessage: '测试唯一 GPT 大脑额度耗尽不递归',
        currentConvId: null,
        freshMessage: '测试唯一 GPT 大脑额度耗尽不递归',
        replyTagsFile: newReplyTagsFile(sb.botDir),
        useMainConversation: true,
        promptHead: 'HEAD',
        promptTail: '\nTAIL',
        freshRecent: '',
        botRoot: sb.botDir,
        rawConfig: { default_brain: 'codex', allowed_brains: ['codex'] },
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.agentFailure, 'quota');
    assert.equal(caught.brain, 'codex');
    const invocations = fs.readFileSync(codexCountFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(invocations.length, 1);

    const codexOnlyNotice = formatTurnErrorReply(caught, {
      rawConfig: { default_brain: 'codex', allowed_brains: ['codex'] },
    });
    assert.match(codexOnlyNotice, /默认大脑（GPT）触发了限流或额度已用完/);
    assert.doesNotMatch(codexOnlyNotice, /切到/);
  } finally {
    process.env.PATH = origPath;
    if (origCodexHome === undefined) delete process.env.CLAWBOT_CODEX_HOME;
    else process.env.CLAWBOT_CODEX_HOME = origCodexHome;
    if (origCodexExe === undefined) delete process.env.CLAWBOT_CODEX_EXE;
    else process.env.CLAWBOT_CODEX_EXE = origCodexExe;
  }

  const sideConversation = { epoch: 2, generation: 5, id: 'agy-side-conv-1', brain: 'agy', running: false };
  const switchedSide = selectTurnConversation({
    brainId: 'claude',
    useMainConversation: false,
    sideConversation,
    sideEpoch: 2,
    generation: 5,
    botRoot: sb.botDir,
  });
  assert.equal(switchedSide.useSide, true);
  assert.equal(switchedSide.currentConvId, null);
  assert.equal(sideConversation.brain, 'claude');
  assert.equal(sideConversation.id, null);

  sideConversation.running = false;
  const retryClaudeSide = selectTurnConversation({
    brainId: 'claude',
    useMainConversation: false,
    sideConversation,
    sideEpoch: 2,
    generation: 5,
    botRoot: sb.botDir,
  });
  assert.equal(retryClaudeSide.currentConvId, null);
});

test('live multi-brain reset clears agy, codex, claude, and gemini sessions so next turns omit --resume and log exact brain labels', async (t) => {
  const sb = createSandboxEnv({ botName: 'reset-all-bot' });
  const mockIlink = await startMockIlinkWithCdn();
  const routinePort = await getFreePort();
  const agyCap = path.join(sb.tmpDir, 'rst-agy.jsonl');
  const codexCap = path.join(sb.tmpDir, 'rst-codex.jsonl');
  const claudeCap = path.join(sb.tmpDir, 'rst-claude.jsonl');
  const geminiCap = path.join(sb.tmpDir, 'rst-gemini.jsonl');

  let serverProc = null;
  let serverLogs = '';

  t.after(async () => {
    if (serverProc && serverProc.exitCode === null && serverProc.signalCode === null) {
      await new Promise((resolve) => {
        serverProc.once('close', () => resolve());
        serverProc.kill('SIGTERM');
      });
    }
    await mockIlink.close();
    await sb.cleanup();
  });

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      port: routinePort,
      webhook_key: 'rst-key',
      base_url: mockIlink.baseUrl,
      bot_token: 'tok-rst-1',
      authorized_user_id: 'u_rst_1',
      user_nickname: '主人',
      bot_name: 'reset-all-bot',
      default_brain: 'agy',
      allowed_brains: ['agy', 'codex', 'claude', 'gemini'],
    }, null, 2),
    'utf8'
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const promptText = JSON.parse(rawStdin)?.message?.content?.[0]?.text || '';
fs.appendFileSync(${JSON.stringify(agyCap)}, JSON.stringify({ args }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: { status: 'OK', conversation_id: 'agy-sess-old', response: 'AGY回复:' + (args.includes('--resume') ? 'RESUMED' : 'FRESH'), usage: { input_tokens: 90, output_tokens: 10 } }
}) + '\\n');
`
  );

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(codexCap)}, JSON.stringify({ args }) + '\\n', 'utf8');
const isResume = args[0] === 'exec' && args[1] === 'resume';
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '22222222-3333-4444-5555-666666666666' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'GPT回复:' + (isResume ? 'RESUMED' : 'FRESH') } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 10 } }) + '\\n');
`
  );

  sb.createFakeBinary(
    'claude',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(claudeCap)}, JSON.stringify({ args }) + '\\n', 'utf8');
const isResume = args.includes('--resume');
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: '33333333-4444-5555-6666-777777777777',
  result: 'Claude回复:' + (isResume ? 'RESUMED' : 'FRESH'),
  usage: { input_tokens: 75, output_tokens: 10 }
}) + '\\n');
`
  );

  sb.createFakeBinary(
    'gemini',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Options:\\n  -o, --output-format <format>\\n  -r, --resume <session>\\n');
  process.exit(0);
}
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(geminiCap)}, JSON.stringify({ args }) + '\\n', 'utf8');
const isResume = args.includes('--resume');
process.stdout.write(JSON.stringify({
  session_id: '44444444-5555-6666-7777-888888888888',
  response: 'Gemini回复:' + (isResume ? 'RESUMED' : 'FRESH'),
  stats: { input_tokens: 60 }
}) + '\\n');
`
  );

  serverProc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({
      ROUTINE_MERGE_TEXT_WAIT_MS: '60',
      ROUTINE_SOFT_TIMEOUT_MS: '700',
      HOME: sb.tmpDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

  const baseUrl = `http://127.0.0.1:${routinePort}`;
  await waitForCondition(async () => {
    try { return (await fetch(`${baseUrl}/health`)).status === 200; } catch { return false; }
  }, { label: 'reset-all-bot /health' });

  let seq = 0;
  const sendTurn = async (text) => {
    seq++;
    const before = mockIlink.calls.sendmessage.length;
    const res = await postWebhook(baseUrl, 'rst-key', {
      message_id: `m-${seq}`,
      from_user_id: 'u_rst_1',
      message_text: text,
      context_token: `c-${seq}`,
    });
    assert.equal(res.status, 200);
    await waitForCondition(() => mockIlink.calls.sendmessage.length > before, {
      label: `turn ${seq} (${text})\n${serverLogs}`,
    });
    return mockIlink.calls.sendmessage[mockIlink.calls.sendmessage.length - 1].body.msg.item_list[0].text_item.text;
  };

  assert.equal(await sendTurn('第一轮用默认agy'), 'AGY回复:FRESH');
  await sendTurn('切到 GPT');
  assert.equal(await sendTurn('第一轮用gpt'), '【GPT】GPT回复:FRESH');
  await sendTurn('切到 claude');
  assert.equal(await sendTurn('第一轮用claude'), '【Claude】Claude回复:FRESH');
  await sendTurn('切到 gemini');
  assert.equal(await sendTurn('第一轮用gemini'), '【Gemini】Gemini回复:FRESH');

  assert.match(serverLogs, /\[Antigravity 思考中\.\.\.\]/);
  assert.match(serverLogs, /\[Antigravity 回复\]:/);
  assert.match(serverLogs, /\[GPT 思考中\.\.\.\]/);
  assert.match(serverLogs, /\[GPT 回复\]:/);
  assert.match(serverLogs, /\[Claude 思考中\.\.\.\]/);
  assert.match(serverLogs, /\[Claude 回复\]:/);
  assert.match(serverLogs, /\[Gemini 思考中\.\.\.\]/);
  assert.match(serverLogs, /\[Gemini 回复\]:/);

  for (const [file, expectedId] of [
    ['routine.json', 'agy-sess-old'],
    ['codex.json', '22222222-3333-4444-5555-666666666666'],
    ['claude.json', '33333333-4444-5555-6666-777777777777'],
    ['gemini.json', '44444444-5555-6666-7777-888888888888'],
  ]) {
    const st = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'state', file), 'utf8'));
    assert.equal(st.conversation_id, expectedId);
  }

  const resetReply = await sendTurn('新会话');
  assert.match(resetReply, /已开启全新对话/);

  for (const file of ['routine.json', 'codex.json', 'claude.json', 'gemini.json']) {
    const st = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'state', file), 'utf8'));
    assert.equal(st.conversation_id, null, `${file} conversation_id should be null after reset`);
    assert.equal(st.conversation_tokens, 0, `${file} conversation_tokens should be 0 after reset`);
  }

  assert.equal(await sendTurn('重置后gemini'), '【Gemini】Gemini回复:FRESH');
  await sendTurn('切到 claude');
  assert.equal(await sendTurn('重置后claude'), '【Claude】Claude回复:FRESH');
  await sendTurn('切到 GPT');
  assert.equal(await sendTurn('重置后gpt'), '【GPT】GPT回复:FRESH');
  await sendTurn('切回默认大脑');
  assert.equal(await sendTurn('重置后agy'), 'AGY回复:FRESH');

  const readCalls = (p) => fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(readCalls(agyCap)[1].args.includes('--resume'), false);
  assert.equal(readCalls(codexCap)[1].args[1] === 'resume', false);
  assert.equal(readCalls(claudeCap)[1].args.includes('--resume'), false);
  assert.equal(readCalls(geminiCap)[1].args.includes('--resume'), false);

  const clearedDirect = resetAllBrainConversations(sb.botDir);
  assert.equal(clearedDirect.includes('routine'), true);
  assert.equal(clearedDirect.includes('codex'), true);
  assert.equal(clearedDirect.includes('claude'), true);
  assert.equal(clearedDirect.includes('gemini'), true);
});

test('delivery video boundaries (#5) and botRoot-scoped quote_cache (#7b)', async (t) => {
  const { createDeliverer } = await import('../core/routine/delivery.js');
  const { loadQuoteCache } = await import('../core/quote_cache.js');
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const otherCwd = fs.mkdtempSync(path.join(sb.tmpDir, 'wrong-cwd-'));
  const mock = await startMockIlinkWithCdn();
  t.after(async () => {
    await mock.close();
    await sb.cleanup();
  });

  const dyDir = path.join(sb.botDir, 'data', 'downloads', 'douyin');
  const clipDir = path.join(sb.botDir, 'data', 'clipper', 'cloud_cuts');
  fs.mkdirSync(dyDir, { recursive: true });
  fs.mkdirSync(clipDir, { recursive: true });

  const parenQuoteVideo = path.join(dyDir, "75123_实操合集(建议收藏)_Don't_miss.mp4");
  const unmentionedFreshVideo = path.join(dyDir, '75999_unmentioned_fresh.mp4');
  const clipperCutVideo = path.join(clipDir, 'cand_078_jujue.mp4');
  fs.writeFileSync(parenQuoteVideo, 'mp4-bytes-1');
  fs.writeFileSync(unmentionedFreshVideo, 'mp4-bytes-2');
  fs.writeFileSync(clipperCutVideo, 'mp4-bytes-3');

  // Set mtime to 25 minutes ago (> old 10-minute cutoff) to verify long transcribe turns still deliver explicit file://
  const twentyFiveMinAgo = new Date(Date.now() - 25 * 60_000);
  fs.utimesSync(parenQuoteVideo, twentyFiveMinAgo, twentyFiveMinAgo);

  // Explicit standalone and inline file:// preserves ) and ' in existing filenames and ignores 10-min cutoff
  const exStandalone = extractMediaPaths(`视频拆解好了：\nfile://${parenQuoteVideo}`, sb.botDir);
  assert.deepEqual(exStandalone.videos, [parenQuoteVideo]);
  const exInline = extractMediaPaths(`视频链接（file://${parenQuoteVideo}）请查收。`, sb.botDir);
  assert.deepEqual(exInline.videos, [parenQuoteVideo]);

  // Implicit backtick path mention or unmentioned fresh social/clipper video MUST NOT auto-push
  const exImplicit = extractMediaPaths(
    `文件已存到 \`${parenQuoteVideo}\` 和 \`${clipperCutVideo}\`，未附协议头`,
    sb.botDir
  );
  assert.deepEqual(exImplicit.videos, []);

  // Bare filename mention in attachTurnMedia MUST NOT auto-attach clipper/video files
  const attachedVideoAttempt = attachTurnMedia('刚切出 cand_078_jujue.mp4 片段', Date.now() - 5000, [], sb.botDir);
  assert.equal(attachedVideoAttempt.includes('file://'), false);

  // createDeliverer passes { botDir: botRoot } so quote_cache writes to botRoot even when process.cwd() differs
  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      bot_token: 'wx-tok-01',
      ilink_bot_id: 'bot-quote-test',
      base_url: mock.baseUrl,
    }),
    'utf8'
  );
  const prevCwd = process.cwd();
  process.chdir(otherCwd);
  try {
    const deliver = createDeliverer({
      botRoot: sb.botDir,
      pushRateLimiter: new PushRateLimiter({ minIntervalMs: 1, maxPerWindow: 20, windowMs: 60_000 }),
    });
    await deliver('user-quote-1', 'ctx-tok-1', '机器人出图说明', '机器人出图说明', false, '帮我画张图');
  } finally {
    process.chdir(prevCwd);
  }

  assert.equal(fs.existsSync(path.join(otherCwd, 'data', 'state', 'quote_cache.json')), false);
  const botCache = loadQuoteCache(sb.botDir);
  const entries = Object.values(botCache.by_id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].from, 'bot');
  assert.match(entries[0].text, /机器人出图说明/);
});
