import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { callAiCopy } from '../core/ai_copy.js';
import {
  CREDENTIAL_SPECS,
  addBot,
  listAuth,
  logoutAuth,
  runDoctor,
  setBotBrains,
  syncAuth,
} from '../core/auth_admin.js';
import {
  HIDDEN_MODEL,
  MENU_KINDS,
  menuPick,
} from '../core/brain_menu.js';
import {
  buildGeminiArgs,
  chosenGeminiModel,
  classifyGeminiFailure,
  clearGeminiCapabilityCache,
  extractGeminiOutput,
  geminiActiveCount,
  geminiAdapter,
  listGeminiModels,
  probeGeminiCapabilities,
  stripAnsi,
} from '../core/brains/gemini.js';
import {
  BRAIN_ADAPTERS,
  buildTurnPrompts,
  getBrainAdapter,
  resolveTurnBrain,
  saveTurnConversation,
  selectTurnConversation,
  totalActiveBrains,
} from '../core/brains/index.js';
import {
  NO_GEMINI_MESSAGE,
  brainCommandReply,
  noBrainMessage,
  parseBrainCommand,
  quotaCommandReply,
} from '../core/routine/commands.js';
import {
  CONVERSATION_LOST_NOTICE,
  isExecutableOnPath,
  readStateAt,
  writeStateAt,
} from '../core/routine/delivery.js';
import { appendLog } from '../core/routine/memory_loader.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTINE_SERVER_PATH = path.join(REPO_ROOT, 'core', 'routine_server.js');
const SCHEDULER_PATH = path.join(REPO_ROOT, 'core', 'scheduler.js');
const AI_COPY_PATH = path.join(REPO_ROOT, 'core', 'ai_copy.js');
const CLAWBOT_BIN = path.join(REPO_ROOT, 'bin', 'clawbot.js');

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

function startMockIlink() {
  const calls = {
    getconfig: [],
    sendtyping: [],
    getuploadurl: [],
    cdnupload: [],
    sendmessage: [],
  };

  return new Promise((resolve, reject) => {
    let baseUrl = '';
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBuf = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'POST' && url.pathname === '/mock-cdn-upload') {
        calls.cdnupload.push({ mediaType: url.searchParams.get('media_type'), bytes: rawBuf.length });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'x-encrypted-param': `enc-gemini-${calls.cdnupload.length}`,
        });
        res.end();
        return;
      }

      const body = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : {};

      if (req.method === 'POST' && url.pathname === '/ilink/bot/getconfig') {
        calls.getconfig.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-gemini-001' }));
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
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-gemini-${calls.sendmessage.length}` }));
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

async function waitForCondition(predicate, { timeoutMs = 8000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await predicate();
    if (val) return val;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function buildIsolatedNoAgyEnv(sb, extra = {}) {
  const base = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k !== 'PATH' && k !== 'CLAWBOT_AGY_EXE') base[k] = v;
  }
  return {
    ...base,
    PATH: sb.binDir,
    HOME: sb.tmpDir,
    ...extra,
  };
}

function findRegularFilesNamed(rootDir, targetName) {
  const found = [];
  function walk(current) {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(fullPath);
      } else if (st.isFile() && entry.name === targetName) {
        found.push(fullPath);
      }
    }
  }
  walk(rootDir);
  return found.sort();
}

test('geminiAdapter 0.1.9 mode strips ANSI CSI/OSC sequences, separates stderr, leaks zero prompt bytes in argv, and caches --help across 5 turns', async (t) => {
  clearGeminiCapabilityCache();
  const sb = createSandboxEnv({ botName: 'gemini-unit-019' });
  t.after(async () => {
    clearGeminiCapabilityCache();
    await sb.cleanup();
  });

  assert.equal(BRAIN_ADAPTERS.gemini, geminiAdapter);
  assert.equal(getBrainAdapter('gemini'), geminiAdapter);
  assert.equal(HIDDEN_MODEL.test('claude-sonnet-4-6'), true);
  assert.equal(noBrainMessage('Gemini'), NO_GEMINI_MESSAGE);

  const rawAnsi = '\n\n\x1b]0;gemini-cli title\x07\x1b[?25l\x1b[38;5;39m你好，这是 0.1.9 纯文本回复\x1b[0m\r\n\x1b]8;;https://example.com\x1b\\链接说明\x1b]8;;\x1b\\\x1b[?25h\n  \n';
  assert.equal(
    extractGeminiOutput(rawAnsi, { hasOutputFormatJson: false, hasResume: false, hasApprovalModeYolo: true }).reply,
    '你好，这是 0.1.9 纯文本回复\n链接说明'
  );
  assert.equal(stripAnsi('\x1b[31m警告\x1b[0m'), '警告');

  const logPath = path.join(sb.tmpDir, 'gemini-019-calls.jsonl');
  const docsDir = path.join(sb.botDir, 'data', 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  const pdfPath = path.join(docsDir, 'summary.pdf');
  const secretMarker = 'GEMINI_STDIN_ONLY_SECRET_8821';

  sb.createFakeBinary(
    'gemini',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ kind: 'help', args }) + '\\n', 'utf8');
  process.stdout.write('Usage: gemini [options]\\n\\nOptions:\\n  -m, --model   Model\\n  -p, --prompt  Prompt\\n  -y, --yolo    Automatically accept all actions\\n');
  process.exit(0);
}
const stdinText = fs.readFileSync(0, 'utf8');
let cmdline = '';
try {
  cmdline = fs.readFileSync('/proc/self/cmdline', 'utf8').split('\\0').filter(Boolean).join(' ');
} catch {}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ kind: 'turn', args, stdinText, cmdline }) + '\\n', 'utf8');
process.stderr.write('\\x1b[33m(node:999) ExperimentalWarning: Loaded cached credentials\\x1b[0m\\n');
const turnMatch = stdinText.match(/TURN_NUMBER=(\\d+)/);
const turnNo = turnMatch ? turnMatch[1] : '0';
if (turnNo === '1') {
  fs.writeFileSync(${JSON.stringify(pdfPath)}, '%PDF-1.4 mock', 'utf8');
}
process.stdout.write('\\n\\x1b[32m第 ' + turnNo + ' 轮回复完成（附图 summary.pdf）\\x1b[0m\\n\\n');
`
  );

  for (let i = 1; i <= 5; i += 1) {
    const res = await geminiAdapter.runTurn({
      promptText: `请处理机密 ${secretMarker} TURN_NUMBER=${i}`,
      botRoot: sb.botDir,
      env: sb.env(),
      rawConfig: { default_brain: 'agy', allowed_brains: ['agy', 'gemini'] },
    });
    assert.equal(res.brain, 'gemini');
    assert.equal(res.conversationId, null);
    assert.deepEqual(res.tags, ['Gemini']);
    assert.doesNotMatch(res.reply, /ExperimentalWarning/);
    assert.doesNotMatch(res.reply, /\x1b/);
    assert.match(res.reply, new RegExp(`第 ${i} 轮回复完成`));
    if (i === 1) {
      assert.match(res.reply, /file:\/\/.*summary\.pdf/);
    }
  }

  assert.equal(geminiActiveCount(), 0);
  assert.equal(totalActiveBrains(), 0);

  const defaultRes = await geminiAdapter.runTurn({
    promptText: `默认模式 ${secretMarker} TURN_NUMBER=6`,
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'gemini', allowed_brains: ['gemini'] },
  });
  assert.deepEqual(defaultRes.tags, []);

  const records = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const helpCalls = records.filter((r) => r.kind === 'help');
  const turnCalls = records.filter((r) => r.kind === 'turn');
  assert.equal(helpCalls.length, 1);
  assert.equal(turnCalls.length, 6);
  for (const call of turnCalls) {
    assert.deepEqual(call.args, ['-y', '-p', '']);
    assert.equal(call.args.join(' ').includes(secretMarker), false);
    assert.equal(call.cmdline.includes(secretMarker), false);
    assert.equal(call.stdinText.includes(secretMarker), true);
  }
});

test('geminiAdapter classifies auth/quota/model/timeout/error, upgrades when --help advertises json+resume, and retries broken resume with CONVERSATION_LOST_NOTICE', async (t) => {
  clearGeminiCapabilityCache();
  const sb = createSandboxEnv({ botName: 'gemini-unit-upgrade' });
  t.after(async () => {
    clearGeminiCapabilityCache();
    await sb.cleanup();
  });

  assert.equal(classifyGeminiFailure('Please login with Google OAuth (401 unauthenticated)'), 'auth');
  assert.equal(classifyGeminiFailure('Error 429: RESOURCE_EXHAUSTED: Rate limit reached'), 'quota');
  assert.equal(classifyGeminiFailure('GoogleGenerativeAI Error: models/gemini-9-ultra is not found'), 'model');
  assert.equal(classifyGeminiFailure('anything', { timedOut: true }), 'timeout');
  assert.equal(classifyGeminiFailure('unexpected crash'), 'error');

  const upgradeCapture = path.join(sb.tmpDir, 'gemini-upgrade.jsonl');
  sb.createFakeBinary(
    'gemini',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Options:\\n  -y, --yolo\\n  -p, --prompt\\n  -m, --model\\n  -o, --output-format <format>\\n  -r, --resume <session_id>\\n');
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(upgradeCapture)}, JSON.stringify({ args, prompt }) + '\\n', 'utf8');
const resumeIdx = args.indexOf('--resume');
const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : '';

if (resumeId === 'dead-gem-session') {
  process.stderr.write('Error: session dead-gem-session not found\\n');
  process.exit(1);
}
if (prompt.includes('TRIGGER_AUTH')) {
  process.stderr.write('Error: Not logged in. Please login first (401)\\n');
  process.exit(1);
}
if (prompt.includes('TRIGGER_QUOTA')) {
  process.stderr.write('Error 429: RESOURCE_EXHAUSTED: Quota exceeded. Resets in 1h15m\\n');
  process.exit(1);
}
if (prompt.includes('TRIGGER_MODEL')) {
  process.stderr.write('Error: models/gemini-bad is not found for API version\\n');
  process.exit(1);
}
if (prompt.includes('TRIGGER_TIMEOUT')) {
  setTimeout(() => {}, 30000);
} else if (prompt.includes('TRIGGER_CRASH')) {
  process.stderr.write('fatal internal panic\\n');
  process.exit(2);
} else {
  const sid = resumeId || 'gem-session-2026';
  process.stdout.write(JSON.stringify({
    response: resumeId ? '使用 resume 接续成功' : '新版 JSON 模式首次回复',
    session_id: sid,
    stats: { models: { 'gemini-2.5-pro': { tokens: { prompt: 640, candidates: 48 } } } },
  }) + '\\n');
}
`
  );

  const caps = await probeGeminiCapabilities({ cwd: sb.botDir, env: sb.env() });
  assert.deepEqual(caps, {
    hasOutputFormatJson: true,
    hasResume: true,
    hasApprovalModeYolo: true,
  });
  assert.deepEqual(
    buildGeminiArgs({ conversationId: 'gem-1', modelId: 'gemini-2.5-pro', capabilities: caps }),
    ['-y', '-p', '', '-m', 'gemini-2.5-pro', '--output-format', 'json', '--resume', 'gem-1']
  );

  const first = await geminiAdapter.runTurn({
    promptText: '第一轮结构化问答',
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'gemini', allowed_brains: ['gemini'] },
  });
  assert.equal(first.reply, '新版 JSON 模式首次回复');
  assert.equal(first.conversationId, 'gem-session-2026');
  assert.equal(first.contextTokens, 640);

  saveTurnConversation(first, {
    useMainConversation: true,
    sameGeneration: true,
    currentConvId: null,
    memoryHash: 'abc',
    botRoot: sb.botDir,
  });
  const sel = selectTurnConversation({
    brainId: 'gemini',
    useMainConversation: true,
    sideConversation: { epoch: -1, generation: -1, id: null, running: false },
    sideEpoch: 0,
    generation: 0,
    botRoot: sb.botDir,
  });
  assert.equal(sel.currentConvId, 'gem-session-2026');

  const second = await geminiAdapter.runTurn({
    promptText: '第二轮继续',
    conversationId: sel.currentConvId,
    freshPrompt: '备用全量提示词',
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'gemini', allowed_brains: ['gemini'] },
  });
  assert.equal(second.reply, '使用 resume 接续成功');
  assert.equal(second.conversationId, 'gem-session-2026');

  const recovered = await geminiAdapter.runTurn({
    promptText: '增量提示词',
    conversationId: 'dead-gem-session',
    freshPrompt: '全量回放提示词',
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'gemini', allowed_brains: ['gemini'] },
  });
  assert.match(recovered.reply, new RegExp(CONVERSATION_LOST_NOTICE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(recovered.reply, /新版 JSON 模式首次回复/);

  await assert.rejects(
    () => geminiAdapter.runTurn({ promptText: 'TRIGGER_AUTH', botRoot: sb.botDir, env: sb.env() }),
    (err) => err.agentFailure === 'auth'
  );

  await assert.rejects(
    () => geminiAdapter.runTurn({ promptText: 'TRIGGER_QUOTA', botRoot: sb.botDir, env: sb.env() }),
    (err) => err.agentFailure === 'quota'
  );
  const recordedQuota = readStateAt('gemini_quota', sb.botDir);
  assert.ok(recordedQuota.hit_at > 0);
  assert.ok(recordedQuota.resets_at > recordedQuota.hit_at);
  assert.match(recordedQuota.detail, /RESOURCE_EXHAUSTED/);

  writeStateAt('brain', { gemini_model: 'gemini-bad', gemini_model_name: 'Gemini Bad' }, sb.botDir);
  await assert.rejects(
    () => geminiAdapter.runTurn({ promptText: 'TRIGGER_MODEL', botRoot: sb.botDir, env: sb.env() }),
    (err) => err.agentFailure === 'model' && err.chosenModel?.id === 'gemini-bad'
  );

  await assert.rejects(
    () => geminiAdapter.runTurn({ promptText: 'TRIGGER_TIMEOUT', botRoot: sb.botDir, env: sb.env(), timeoutMs: 120 }),
    (err) => err.agentFailure === 'timeout'
  );

  await assert.rejects(
    () => geminiAdapter.runTurn({ promptText: 'TRIGGER_CRASH', botRoot: sb.botDir, env: sb.env() }),
    (err) => err.agentFailure === 'error'
  );
  assert.equal(geminiActiveCount(), 0);
});

test('WeChat Gemini commands, model menu, ai_copy fallback without agy, and single shared .gemini/oauth_creds.json symlink coexist with agy', async (t) => {
  clearGeminiCapabilityCache();
  const sb = createSandboxEnv({ botName: 'gemini-cmd-auth-bot' });
  t.after(async () => {
    clearGeminiCapabilityCache();
    await sb.cleanup();
  });

  assert.ok(MENU_KINDS.includes('gemini_model'));
  assert.deepEqual(parseBrainCommand('用 gemini 帮我总结'), { kind: 'once', brain: 'gemini', prompt: '帮我总结' });
  assert.deepEqual(parseBrainCommand('让 gemini 翻译这段话'), { kind: 'once', brain: 'gemini', prompt: '翻译这段话' });
  assert.deepEqual(parseBrainCommand('gemini: 你好世界'), { kind: 'once', brain: 'gemini', prompt: '你好世界' });
  assert.deepEqual(parseBrainCommand('切到 gemini'), { kind: 'switch', brain: 'gemini' });
  assert.deepEqual(parseBrainCommand('换成 gemini'), { kind: 'switch', brain: 'gemini' });
  assert.deepEqual(parseBrainCommand('用 gemini 回答'), { kind: 'switch', brain: 'gemini' });
  assert.deepEqual(parseBrainCommand('gemini 模型'), { kind: 'gemini_model_menu' });
  assert.deepEqual(parseBrainCommand('退出 gemini'), { kind: 'back_default' });
  assert.deepEqual(parseBrainCommand('查 gemini 额度'), { kind: 'quota' });

  const blockedCfg = { role: 'admin', default_brain: 'agy', allowed_brains: ['agy'] };
  assert.equal(
    resolveTurnBrain({ messageText: '用 gemini 你好', rawConfig: blockedCfg, brainState: {} }).blockedReply,
    NO_GEMINI_MESSAGE
  );
  assert.equal(
    await brainCommandReply({ kind: 'switch', brain: 'gemini' }, null, blockedCfg, { botRoot: sb.botDir, env: sb.env() }),
    NO_GEMINI_MESSAGE
  );
  assert.equal(
    await brainCommandReply({ kind: 'gemini_model_menu' }, null, blockedCfg, { botRoot: sb.botDir, env: sb.env() }),
    NO_GEMINI_MESSAGE
  );
  const hiddenBrainMenu = await brainCommandReply({ kind: 'brain_menu' }, null, blockedCfg, { botRoot: sb.botDir, env: sb.env() });
  assert.doesNotMatch(hiddenBrainMenu, /Gemini/);
  const hiddenQuota = await quotaCommandReply({}, blockedCfg, { botRoot: sb.botDir, env: sb.env() });
  assert.doesNotMatch(hiddenQuota, /【Gemini】|【默认大脑 Gemini】/);

  fs.mkdirSync(path.join(sb.tmpDir, '.gemini'), { recursive: true });
  fs.writeFileSync(
    path.join(sb.tmpDir, '.gemini', 'settings.json'),
    JSON.stringify({ model: { name: 'gemini-2.5-custom-exp' } }),
    'utf8'
  );
  const catalog = await listGeminiModels({ botRoot: sb.botDir, env: sb.env() });
  assert.equal(catalog.models[0].id, 'gemini-2.5-custom-exp');
  assert.equal(catalog.models[1].id, 'gemini-2.5-pro');
  assert.equal(catalog.models[2].id, 'gemini-2.5-flash');

  const enabledCfg = { role: 'user', default_brain: 'agy', allowed_brains: ['agy', 'gemini'] };
  const modelMenu = await brainCommandReply({ kind: 'gemini_model_menu' }, null, enabledCfg, { botRoot: sb.botDir, env: sb.env() });
  assert.match(modelMenu, /Gemini 能用的模型/);
  assert.match(modelMenu, /gemini-2\.5-custom-exp/);

  const pickFlash = menuPick('3', readStateAt('brain', sb.botDir));
  const pickReply = await brainCommandReply(null, pickFlash, enabledCfg, { botRoot: sb.botDir, env: sb.env() });
  assert.match(pickReply, /Gemini 2\.5 Flash/);
  const afterPick = readStateAt('brain', sb.botDir);
  assert.equal(afterPick.mode, 'gemini');
  assert.deepEqual(chosenGeminiModel(afterPick), { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' });

  appendLog('微信接收 (u1): 记住暗号是青松', sb.botDir);
  appendLog('AI回复(实时): 好的，已记住青松', sb.botDir);
  const statelessPrompts = buildTurnPrompts({
    brainId: 'gemini',
    currentConvId: null,
    messageText: '刚才的暗号是什么',
    botRoot: sb.botDir,
  });
  assert.match(statelessPrompts.fullMessage, /记住暗号是青松/);
  assert.match(statelessPrompts.fullMessage, /好的，已记住青松/);

  sb.createFakeBinary(
    'gemini',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Usage: gemini -y -p <prompt> -m <model>\\n');
  process.exit(0);
}
const stdinText = fs.readFileSync(0, 'utf8');
if (stdinText.includes('FAIL_COPY')) {
  process.stderr.write('Please login (401)\\n');
  process.exit(1);
}
process.stdout.write('\\x1b[36m早安主人，今日晴空万里 23°C！\\x1b[0m\\n');
`
  );

  const noAgyEnv = buildIsolatedNoAgyEnv(sb);
  assert.equal(isExecutableOnPath('agy', noAgyEnv), false);
  assert.equal(isExecutableOnPath('gemini', noAgyEnv), true);

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      user_nickname: '小主人',
      bot_name: '松果助手',
      default_brain: 'agy',
      allowed_brains: ['agy', 'gemini'],
    }),
    'utf8'
  );

  const copyOut = await callAiCopy('播报早间天气', { botRoot: sb.botDir, env: noAgyEnv, timeoutMs: 5000 });
  assert.equal(copyOut, '早安主人，今日晴空万里 23°C！');
  const schedOk = readStateAt('agent_scheduler', sb.botDir);
  assert.equal(schedOk.fail_streak, 0);
  assert.ok(schedOk.last_ok_at > 0);

  await assert.rejects(
    () => callAiCopy('FAIL_COPY', { botRoot: sb.botDir, env: noAgyEnv, timeoutMs: 5000 }),
    /AI 文案生成失败/
  );
  const schedFail = readStateAt('agent_scheduler', sb.botDir);
  assert.equal(schedFail.fail_streak, 1);
  assert.equal(schedFail.last_error_kind, 'auth');

  assert.ok(CREDENTIAL_SPECS.gemini);
  assert.equal(CREDENTIAL_SPECS.gemini.primary, '.gemini/oauth_creds.json');
  assert.deepEqual(CREDENTIAL_SPECS.gemini.companions, ['.gemini/settings.json']);

  const repoDir = path.join(sb.tmpDir, 'auth-repo');
  const botsDir = path.join(repoDir, 'bots');
  const starterDir = path.join(botsDir, 'starter-bot');
  const rootHome = path.join(sb.tmpDir, 'root-home');
  const homeBaseDir = path.join(sb.tmpDir, 'sandbox-homes');
  const systemHomeDir = path.join(sb.tmpDir, 'system-homes');
  const sharedAuthDir = path.join(sb.tmpDir, 'shared-auth');
  const alertConfigPath = path.join(repoDir, 'alert.json');
  fs.mkdirSync(starterDir, { recursive: true });
  fs.writeFileSync(path.join(starterDir, 'MEMORY.example.md'), '# Memory\n', 'utf8');

  const adminPaths = {
    repoDir,
    botsDir,
    rootHome,
    homeBaseDir,
    systemHomeDir,
    sharedAuthDir,
    alertConfigPath,
  };

  addBot({ name: 'admin-bot', role: 'admin', ...adminPaths });
  addBot({ name: 'family-bot', role: 'user', ...adminPaths });
  setBotBrains({ name: 'family-bot', enable: 'gemini', ...adminPaths });

  for (const bot of ['admin-bot', 'family-bot']) {
    fs.mkdirSync(path.join(homeBaseDir, bot), { recursive: true });
  }
  fs.mkdirSync(path.join(rootHome, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(
    path.join(rootHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    '{"token":"agy-tok-1"}\n',
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(rootHome, '.gemini', 'antigravity-cli', 'settings.json'),
    '{"model":"gemini-2.5-pro"}\n',
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(rootHome, '.gemini', 'oauth_creds.json'),
    '{"access_token":"gem-tok-1","refresh_token":"r1"}\n',
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(rootHome, '.gemini', 'settings.json'),
    '{"selectedAuthType":"oauth-personal","model":"gemini-2.5-pro"}\n',
    { mode: 0o600 }
  );

  syncAuth({ brain: 'agy', all: true, ...adminPaths });
  const cliEnv = {
    ...noAgyEnv,
    CLAWBOT_REPO_DIR: repoDir,
    CLAWBOT_BOTS_DIR: botsDir,
    CLAWBOT_ROOT_HOME: rootHome,
    CLAWBOT_HOMEBASE: homeBaseDir,
    CLAWBOT_SYSTEM_HOME: systemHomeDir,
    CLAWBOT_SHARED_AUTH_DIR: sharedAuthDir,
    CLAWBOT_ALERT_CONFIG: alertConfigPath,
  };
  const syncGeminiRaw = execFileSync(
    process.execPath,
    [CLAWBOT_BIN, 'auth', 'sync', '--brain', 'gemini', '--all', '--json'],
    { env: cliEnv, encoding: 'utf8' }
  );
  const syncGeminiRes = JSON.parse(syncGeminiRaw);
  assert.ok(syncGeminiRes.sharedFiles.gemini.length >= 1);

  const canonicalGemini = path.join(sharedAuthDir, 'gemini', 'oauth_creds.json');
  const canonicalAgy = path.join(sharedAuthDir, 'agy', 'antigravity-oauth-token');
  assert.deepEqual(findRegularFilesNamed(repoDir, 'oauth_creds.json'), []);
  assert.deepEqual(
    [
      ...findRegularFilesNamed(rootHome, 'oauth_creds.json'),
      ...findRegularFilesNamed(homeBaseDir, 'oauth_creds.json'),
      ...findRegularFilesNamed(sharedAuthDir, 'oauth_creds.json'),
    ],
    [canonicalGemini]
  );

  for (const homeDir of [rootHome, path.join(homeBaseDir, 'admin-bot'), path.join(homeBaseDir, 'family-bot')]) {
    const gemLink = path.join(homeDir, '.gemini', 'oauth_creds.json');
    const agyLink = path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    assert.equal(fs.lstatSync(gemLink).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(agyLink).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(gemLink), fs.realpathSync(canonicalGemini));
    assert.equal(fs.realpathSync(agyLink), fs.realpathSync(canonicalAgy));
  }

  logoutAuth({ brain: 'gemini', all: true, ...adminPaths });
  for (const bot of ['admin-bot', 'family-bot']) {
    const gemLink = path.join(homeBaseDir, bot, '.gemini', 'oauth_creds.json');
    const agyLink = path.join(homeBaseDir, bot, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    assert.throws(() => fs.lstatSync(gemLink), { code: 'ENOENT' });
    assert.equal(fs.lstatSync(agyLink).isSymbolicLink(), true);
  }
  syncAuth({ brain: 'gemini', all: true, ...adminPaths });
  const authList = listAuth(adminPaths);
  assert.equal(authList.sharedStore.slots.gemini.primary.present, true);
  assert.equal(authList.sharedStore.slots.agy.primary.present, true);
});

test('live e2e (a/b): gemini-only bot without agy on PATH completes 2-turn stateless reference chat, delivers scheduled weather broadcast, and passes clawbot doctor', async (t) => {
  clearGeminiCapabilityCache();
  const sb = createSandboxEnv({ botName: 'gemini-only-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const geminiCapture = path.join(sb.tmpDir, 'gemini-live-calls.jsonl');
  let serverProc = null;
  let schedulerProc = null;
  let serverLogs = '';
  let schedulerLogs = '';

  t.after(async () => {
    for (const proc of [schedulerProc, serverProc]) {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        await new Promise((resolve) => {
          proc.once('close', () => resolve());
          proc.kill('SIGTERM');
        });
      }
    }
    clearGeminiCapabilityCache();
    await mockIlink.close();
    await sb.cleanup();
  });

  fs.mkdirSync(path.join(sb.botDir, 'data', 'state'), { recursive: true });
  fs.writeFileSync(
    path.join(sb.botDir, 'MEMORY.md'),
    '# 长期记忆\n- 偏好城市：青松市\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'data', 'state', 'forwarder.json'),
    JSON.stringify({ last_context_token: 'ctx-gem-sched-1' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      port: routinePort,
      webhook_key: 'gemini-only-secret',
      base_url: mockIlink.baseUrl,
      bot_token: 'wx-gem-tok',
      authorized_user_id: 'user_gemini_only',
      user_nickname: '主人',
      bot_name: 'gemini-only-bot',
      role: 'admin',
      default_brain: 'gemini',
      allowed_brains: ['gemini'],
    }),
    { encoding: 'utf8', mode: 0o600 }
  );
  fs.chmodSync(sb.botDir, 0o700);
  fs.writeFileSync(
    path.join(sb.tmpDir, 'alert.json'),
    JSON.stringify({ owner_bot: 'gemini-only-bot' }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(sb.botDir, 'tasks.js'),
    `import { callAiCopy } from ${JSON.stringify(AI_COPY_PATH)};
const parts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
}).formatToParts(new Date());
const hm = Object.fromEntries(parts.map((p) => [p.type, p.value]));
export const TASKS = [
  {
    id: 'weather_morning',
    name: '早间天气',
    hour: parseInt(hm.hour, 10),
    minute: parseInt(hm.minute, 10),
    workdaysOnly: false,
    memoryDigest: false,
    generateCopy: async () => callAiCopy('请播报早间天气：青松市晴朗 22°C'),
  },
];
`,
    'utf8'
  );

  sb.createFakeBinary(
    'gemini',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  fs.appendFileSync(${JSON.stringify(geminiCapture)}, JSON.stringify({ kind: 'help', args }) + '\\n', 'utf8');
  process.stdout.write('Usage: gemini [options]\\n  -y, --yolo\\n  -p, --prompt\\n  -m, --model\\n');
  process.exit(0);
}
const stdinText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(geminiCapture)}, JSON.stringify({ kind: 'turn', args, stdinText }) + '\\n', 'utf8');
if (stdinText.includes('请播报早间天气')) {
  process.stdout.write('\\x1b[32m早上好主人，今日青松市晴朗 22°C，微风舒爽！\\x1b[0m\\n');
  process.exit(0);
}
const userLines = [...stdinText.matchAll(/\\[微信用户 [^\\]]+\\]:\\s*(.+)/g)];
const currentMsg = userLines.length ? userLines[userLines.length - 1][1].trim() : '';
if (currentMsg.includes('刚才的暗号是什么')) {
  const codeMatch = stdinText.match(/记住暗号是([\\u4e00-\\u9fa5A-Za-z0-9]+)/);
  const code = codeMatch ? codeMatch[1] : '未找到';
  process.stdout.write('\\x1b[36m刚才的暗号是' + code + '\\x1b[0m\\n');
  process.exit(0);
}
process.stdout.write('\\x1b[32m好的主人，已经记住暗号了\\x1b[0m\\n');
`
  );

  const noAgyEnv = buildIsolatedNoAgyEnv(sb, {
    ROUTINE_MERGE_TEXT_WAIT_MS: '40',
    CLAWBOT_MEMORY_SNAPSHOT_MS: '600000',
  });
  assert.equal(isExecutableOnPath('agy', noAgyEnv), false);
  assert.equal(isExecutableOnPath('gemini', noAgyEnv), true);

  serverProc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: noAgyEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

  const baseUrl = `http://127.0.0.1:${routinePort}`;
  await waitForCondition(async () => {
    try { return (await fetch(`${baseUrl}/health`)).status === 200; } catch { return false; }
  }, { label: 'gemini-only-bot /health' });

  const r1 = await postWebhook(baseUrl, 'gemini-only-secret', {
    message_id: 'go-1',
    from_user_id: 'user_gemini_only',
    message_text: '记住暗号是青松',
    context_token: 'ctx-go-1',
  });
  assert.equal(r1.status, 200);
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 1, { label: `turn 1 (${serverLogs})` });
  const reply1 = mockIlink.calls.sendmessage[0].body.msg.item_list[0].text_item.text;
  assert.equal(reply1, '好的主人，已经记住暗号了');
  assert.doesNotMatch(reply1, /【Gemini】/);

  const r2 = await postWebhook(baseUrl, 'gemini-only-secret', {
    message_id: 'go-2',
    from_user_id: 'user_gemini_only',
    message_text: '刚才的暗号是什么',
    context_token: 'ctx-go-2',
  });
  assert.equal(r2.status, 200);
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 2, { label: `turn 2 (${serverLogs})` });
  const reply2 = mockIlink.calls.sendmessage[1].body.msg.item_list[0].text_item.text;
  assert.equal(reply2, '刚才的暗号是青松');
  assert.doesNotMatch(reply2, /【Gemini】/);

  schedulerProc = spawn(process.execPath, [SCHEDULER_PATH], {
    cwd: sb.botDir,
    env: noAgyEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  schedulerProc.stdout.on('data', (d) => { schedulerLogs += d.toString('utf8'); });
  schedulerProc.stderr.on('data', (d) => { schedulerLogs += d.toString('utf8'); });

  await waitForCondition(
    () => mockIlink.calls.sendmessage.some((c) =>
      (c.body?.msg?.item_list?.[0]?.text_item?.text || '').includes('青松市晴朗 22°C')
    ),
    { timeoutMs: 10000, label: `scheduler weather broadcast (${schedulerLogs})` }
  );

  const rQuota = await postWebhook(baseUrl, 'gemini-only-secret', {
    message_id: 'go-3',
    from_user_id: 'user_gemini_only',
    message_text: '额度',
    context_token: 'ctx-go-3',
  });
  assert.equal(rQuota.status, 200);
  await waitForCondition(
    () => mockIlink.calls.sendmessage.some((c) =>
      (c.body?.msg?.item_list?.[0]?.text_item?.text || '').includes('【默认大脑 Gemini】')
    ),
    { label: `gemini quota (${serverLogs})` }
  );
  const quotaMsg = mockIlink.calls.sendmessage
    .map((c) => c.body?.msg?.item_list?.[0]?.text_item?.text || '')
    .find((txt) => txt.includes('【默认大脑 Gemini】'));
  assert.doesNotMatch(quotaMsg, /Antigravity|GPT|Claude/);

  const captured = fs.readFileSync(geminiCapture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const routineTurn2 = captured.find((c) => c.kind === 'turn' && c.stdinText.includes('刚才的暗号是什么'));
  assert.ok(routineTurn2);
  assert.match(routineTurn2.stdinText, /偏好城市：青松市/);
  assert.match(routineTurn2.stdinText, /记住暗号是青松/);

  const doctorReport = runDoctor({
    repoDir: sb.tmpDir,
    botsDir: path.join(sb.tmpDir, 'bots'),
    rootHome: path.join(sb.tmpDir, 'empty-root'),
    homeBaseDir: path.join(sb.tmpDir, 'empty-homes'),
    systemHomeDir: path.join(sb.tmpDir, 'empty-sys'),
    sharedAuthDir: path.join(sb.tmpDir, 'shared-auth'),
    alertConfigPath: path.join(sb.tmpDir, 'alert.json'),
    envPath: noAgyEnv.PATH,
  });
  assert.equal(doctorReport.ok, true);
  const binCheck = doctorReport.checks.find((c) => c.id === 'brain_binaries');
  assert.equal(binCheck?.status, 'ok');
  assert.ok(binCheck?.detail?.gemini);
});

test('live e2e (c): multi-brain bot prefixes secondary Gemini replies with 【Gemini】, and switch-off guard blocks Gemini commands with zero gemini spawns', async (t) => {
  clearGeminiCapabilityCache();
  const sbMulti = createSandboxEnv({ botName: 'multi-gem-bot' });
  const sbGuard = createSandboxEnv({ botName: 'guard-gem-bot' });
  const mockMulti = await startMockIlink();
  const mockGuard = await startMockIlink();
  const portMulti = await getFreePort();
  const portGuard = await getFreePort();
  const geminiSentinel = path.join(sbGuard.tmpDir, 'gemini-spawned.sentinel');
  const agySentinel = path.join(sbGuard.tmpDir, 'agy-spawned.sentinel');
  let procMulti = null;
  let procGuard = null;
  let logsMulti = '';
  let logsGuard = '';

  t.after(async () => {
    for (const proc of [procMulti, procGuard]) {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        await new Promise((resolve) => {
          proc.once('close', () => resolve());
          proc.kill('SIGTERM');
        });
      }
    }
    clearGeminiCapabilityCache();
    await mockMulti.close();
    await mockGuard.close();
    await sbMulti.cleanup();
    await sbGuard.cleanup();
  });

  fs.writeFileSync(
    path.join(sbMulti.botDir, 'config.json'),
    JSON.stringify({
      port: portMulti,
      webhook_key: 'multi-gem-secret',
      base_url: mockMulti.baseUrl,
      bot_token: 'wx-mgm-tok',
      authorized_user_id: 'user_multi_gem',
      user_nickname: '主人',
      bot_name: 'multi-gem-bot',
      role: 'user',
      default_brain: 'agy',
      allowed_brains: ['agy', 'gemini'],
    }),
    'utf8'
  );

  sbMulti.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: { status: 'OK', conversation_id: 'agy-conv-1', response: '默认大脑回复', usage: { input_tokens: 50, output_tokens: 10 } },
}) + '\\n');
`
  );
  sbMulti.createFakeBinary(
    'gemini',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Usage: gemini -y -p <prompt>\\n');
  process.exit(0);
}
fs.readFileSync(0, 'utf8');
process.stdout.write('来自副脑 Gemini 的回复\\n');
`
  );

  procMulti = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sbMulti.botDir,
    env: sbMulti.env({ ROUTINE_MERGE_TEXT_WAIT_MS: '40', HOME: sbMulti.tmpDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procMulti.stdout.on('data', (d) => { logsMulti += d.toString('utf8'); });
  procMulti.stderr.on('data', (d) => { logsMulti += d.toString('utf8'); });

  const urlMulti = `http://127.0.0.1:${portMulti}`;
  await waitForCondition(async () => {
    try { return (await fetch(`${urlMulti}/health`)).status === 200; } catch { return false; }
  }, { label: 'multi-gem-bot /health' });

  await postWebhook(urlMulti, 'multi-gem-secret', {
    message_id: 'mg-1',
    from_user_id: 'user_multi_gem',
    message_text: '用 gemini 总结要点',
    context_token: 'ctx-mg-1',
  });
  await waitForCondition(() => mockMulti.calls.sendmessage.length >= 1, { label: `mg turn 1 (${logsMulti})` });
  assert.equal(mockMulti.calls.sendmessage[0].body.msg.item_list[0].text_item.text, '【Gemini】来自副脑 Gemini 的回复');

  await postWebhook(urlMulti, 'multi-gem-secret', {
    message_id: 'mg-2',
    from_user_id: 'user_multi_gem',
    message_text: '切到 gemini',
    context_token: 'ctx-mg-2',
  });
  await waitForCondition(() => mockMulti.calls.sendmessage.length >= 2, { label: `mg switch (${logsMulti})` });
  assert.match(mockMulti.calls.sendmessage[1].body.msg.item_list[0].text_item.text, /接下来用 Gemini 回答/);

  await postWebhook(urlMulti, 'multi-gem-secret', {
    message_id: 'mg-3',
    from_user_id: 'user_multi_gem',
    message_text: '继续说',
    context_token: 'ctx-mg-3',
  });
  await waitForCondition(() => mockMulti.calls.sendmessage.length >= 3, { label: `mg turn 3 (${logsMulti})` });
  assert.equal(mockMulti.calls.sendmessage[2].body.msg.item_list[0].text_item.text, '【Gemini】来自副脑 Gemini 的回复');

  fs.writeFileSync(
    path.join(sbGuard.botDir, 'config.json'),
    JSON.stringify({
      port: portGuard,
      webhook_key: 'guard-gem-secret',
      base_url: mockGuard.baseUrl,
      bot_token: 'wx-ggm-tok',
      authorized_user_id: 'user_guard_gem',
      user_nickname: '主人',
      bot_name: 'guard-gem-bot',
      role: 'user',
      allowed_brains: ['agy'],
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sbGuard.botDir, 'profile.json'),
    JSON.stringify({
      role: 'admin',
      default_brain: 'gemini',
      allowed_brains: ['agy', 'gemini'],
    }),
    'utf8'
  );

  sbGuard.createFakeBinary('gemini', `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(geminiSentinel)}, '1'); process.exit(1);`);
  sbGuard.createFakeBinary('agy', `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(agySentinel)}, '1'); process.exit(1);`);

  procGuard = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sbGuard.botDir,
    env: sbGuard.env({ ROUTINE_MERGE_TEXT_WAIT_MS: '40', HOME: sbGuard.tmpDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procGuard.stdout.on('data', (d) => { logsGuard += d.toString('utf8'); });
  procGuard.stderr.on('data', (d) => { logsGuard += d.toString('utf8'); });

  const urlGuard = `http://127.0.0.1:${portGuard}`;
  await waitForCondition(async () => {
    try { return (await fetch(`${urlGuard}/health`)).status === 200; } catch { return false; }
  }, { label: 'guard-gem-bot /health' });

  const blockedPhrases = ['用 gemini 你好', '切到 gemini', 'gemini: 你好', 'gemini 模型'];
  for (const [idx, phrase] of blockedPhrases.entries()) {
    const res = await postWebhook(urlGuard, 'guard-gem-secret', {
      message_id: `gg-${idx + 1}`,
      from_user_id: 'user_guard_gem',
      message_text: phrase,
      context_token: `ctx-gg-${idx + 1}`,
    });
    assert.equal(res.status, 200);
    await waitForCondition(() => mockGuard.calls.sendmessage.length >= idx + 1, {
      label: `guard phrase ${phrase} (${logsGuard})`,
    });
    assert.equal(mockGuard.calls.sendmessage[idx].body.msg.item_list[0].text_item.text, NO_GEMINI_MESSAGE);
  }

  assert.equal(fs.existsSync(geminiSentinel), false);
  assert.equal(fs.existsSync(agySentinel), false);
});
