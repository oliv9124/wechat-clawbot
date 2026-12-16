import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CREDENTIAL_SPECS,
  addBot,
  listAuth,
  runDoctor,
  setBotBrains,
  syncAuth,
} from '../core/auth_admin.js';
import {
  CLAUDE_EFFORT_LEVELS,
  MENU_KINDS,
  brainMenuItems,
  menuPick,
} from '../core/brain_menu.js';
import {
  claudeActiveCount,
  claudeAdapter,
  chosenClaudeEffort,
  chosenClaudeModel,
  listClaudeModels,
} from '../core/brains/claude.js';
import {
  BRAIN_ADAPTERS,
   getBrainAdapter,
  resolveTurnBrain,
  saveTurnConversation,
  selectTurnConversation,
  totalActiveBrains,
} from '../core/brains/index.js';
import {
  NO_CLAUDE_MESSAGE,
  brainCommandReply,
  parseBrainCommand,
  quotaCommandReply,
} from '../core/routine/commands.js';
import {
  CONVERSATION_LOST_NOTICE,
  isExecutableOnPath,
  readStateAt,
  writeStateAt,
} from '../core/routine/delivery.js';
import { cleanupOldSessions, describeCleanup, referencedIds } from '../core/session_cleanup.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTINE_SERVER_PATH = path.join(REPO_ROOT, 'core', 'routine_server.js');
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
          'x-encrypted-param': `enc-claude-${calls.cdnupload.length}`,
        });
        res.end();
        return;
      }

      const body = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : {};

      if (req.method === 'POST' && url.pathname === '/ilink/bot/getconfig') {
        calls.getconfig.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-claude-001' }));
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
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-claude-${calls.sendmessage.length}` }));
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
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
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

test('claudeAdapter streams 200 NDJSON events with bounded buffer, zero argv prompt leakage, IS_SANDBOX=1, --resume, media attach, and reply tags', async (t) => {
  const sb = createSandboxEnv({ botName: 'claude-unit-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  assert.equal(BRAIN_ADAPTERS.claude, claudeAdapter);
  assert.equal(getBrainAdapter('claude')?.stateName, 'claude');
  assert.equal(claudeActiveCount(), 0);
  assert.equal(totalActiveBrains(), 0);

  const captureFile = path.join(sb.tmpDir, 'claude-unit-calls.jsonl');
  const docsDir = path.join(sb.botDir, 'data', 'docs');
  const generatedDoc = path.join(docsDir, 'digest.pdf');

  sb.createFakeBinary(
    'claude',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const rawStdin = fs.readFileSync(0, 'utf8');
let procCmdline = '';
try { procCmdline = fs.readFileSync('/proc/self/cmdline', 'utf8'); } catch {}
const lines = rawStdin.trim().split('\\n');
const payload = JSON.parse(lines[0]);
const prompt = payload?.message?.content || '';
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args,
  procCmdline,
  isSandbox: process.env.IS_SANDBOX || '',
  stdinType: payload?.type,
  stdinRole: payload?.message?.role,
  prompt,
}) + '\\n', 'utf8');

const resumeIdx = args.indexOf('--resume');
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : '22222222-3333-4444-8555-666666666666';

if (prompt.includes('FALLBACK_ASSISTANT_ONLY')) {
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    session_id: sessionId,
    message: {
      content: [{ type: 'text', text: '来自 assistant 文本块的兜底回复' }],
      usage: { input_tokens: 120, cache_creation_input_tokens: 30, cache_read_input_tokens: 50, output_tokens: 18 },
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: '' }) + '\\n');
  process.exit(0);
}

fs.mkdirSync(${JSON.stringify(docsDir)}, { recursive: true });
fs.writeFileSync(${JSON.stringify(generatedDoc)}, 'pdf-content', 'utf8');

process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\\n');
for (let i = 1; i <= 198; i++) {
  const line = JSON.stringify({
    type: 'assistant',
    session_id: sessionId,
    message: {
      content: [{ type: 'text', text: '中间流片段-' + i + '-' + '汉'.repeat(40) }],
      usage: {
        input_tokens: 500 + i,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 2400,
        output_tokens: 20,
      },
    },
  }) + '\\n';
  const buf = Buffer.from(line, 'utf8');
  const splitAt = Math.floor(buf.length / 2) + 1;
  process.stdout.write(buf.subarray(0, splitAt));
  process.stdout.write(buf.subarray(splitAt));
}
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: sessionId,
  result: '已完成两百条事件解析，生成了 digest.pdf',
  usage: {
    input_tokens: 700,
    cache_creation_input_tokens: 150,
    cache_read_input_tokens: 3150,
    output_tokens: 64,
  },
}) + '\\n');
`
  );

  const secretPrompt = '机密提示词_SECRET_ARGV_CHECK_9911\n请整理摘要';
  const turn1 = await claudeAdapter.runTurn({
    promptText: secretPrompt,
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'agy', allowed_brains: ['agy', 'claude'] },
  });

  assert.equal(turn1.brain, 'claude');
  assert.equal(turn1.conversationId, '22222222-3333-4444-8555-666666666666');
  assert.equal(turn1.contextTokens, 4000);
  assert.deepEqual(turn1.tags, ['Claude']);
  assert.ok(turn1.maxBufferChars < 16 * 1024 * 1024);
  assert.match(turn1.reply, /^已完成两百条事件解析，生成了 digest\.pdf/);
  assert.match(turn1.reply, new RegExp(`file://${generatedDoc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  writeStateAt('brain', {
    mode: 'claude',
    claude_model: 'claude-opus-4-6',
    claude_model_name: 'Claude Opus 4.6',
    claude_effort: 'max',
  }, sb.botDir);

  const turn2 = await claudeAdapter.runTurn({
    promptText: 'FALLBACK_ASSISTANT_ONLY',
    conversationId: turn1.conversationId,
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'claude', allowed_brains: ['claude'] },
  });

  assert.equal(turn2.reply, '来自 assistant 文本块的兜底回复');
  assert.equal(turn2.conversationId, '22222222-3333-4444-8555-666666666666');
  assert.equal(turn2.contextTokens, 200);
  assert.deepEqual(turn2.tags, []);

  sb.createFakeBinary(
    'agy',
    `process.stdout.write(JSON.stringify({
  event: 'result',
  result: { status: 'OK', conversation_id: 'agy-nondefault-1', response: '副脑Agy回复', usage: { input_tokens: 40, output_tokens: 10 } },
}) + '\\n');`
  );
  const agyNonDefault = await getBrainAdapter('agy').runTurn({
    promptText: '测试非默认agy标签',
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'claude', allowed_brains: ['claude', 'agy'] },
  });
  assert.deepEqual(agyNonDefault.tags, ['Antigravity']);

  const recorded = fs.readFileSync(captureFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(recorded.length, 2);

  assert.equal(recorded[0].isSandbox, '1');
  assert.equal(recorded[0].stdinType, 'user');
  assert.equal(recorded[0].stdinRole, 'user');
  assert.equal(recorded[0].prompt, secretPrompt);
  assert.deepEqual(recorded[0].args, [
    '-p',
    '--verbose',
    '--dangerously-skip-permissions',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]);
  for (const arg of recorded[0].args) {
    assert.equal(arg.includes('SECRET_ARGV_CHECK_9911'), false);
    assert.equal(arg.includes('机密提示词'), false);
  }
  assert.equal(recorded[0].procCmdline.includes('SECRET_ARGV_CHECK_9911'), false);
  assert.equal(recorded[0].procCmdline.includes('机密提示词'), false);

  assert.deepEqual(recorded[1].args, [
    '-p',
    '--verbose',
    '--dangerously-skip-permissions',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--resume',
    '22222222-3333-4444-8555-666666666666',
    '--model',
    'claude-opus-4-6',
    '--effort',
    'max',
  ]);
});

test('claudeAdapter retries broken --resume session with freshPrompt + CONVERSATION_LOST_NOTICE, classifies errors, and rotates claude.json at >80k tokens', async (t) => {
  const sb = createSandboxEnv({ botName: 'claude-err-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  const callsFile = path.join(sb.tmpDir, 'claude-err-calls.jsonl');
  sb.createFakeBinary(
    'claude',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const payload = JSON.parse(fs.readFileSync(0, 'utf8').trim());
const prompt = payload?.message?.content || '';
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, prompt }) + '\\n', 'utf8');

const resumeIdx = args.indexOf('--resume');
if (resumeIdx >= 0 && args[resumeIdx + 1] === 'dead0000-0000-4000-8000-000000000001') {
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'error',
    is_error: true,
    result: 'No conversation found with session ID dead0000-0000-4000-8000-000000000001',
  }) + '\\n');
  process.exit(1);
}

if (prompt.includes('TRIGGER_AUTH_ERR')) {
  process.stdout.write(JSON.stringify({
    type: 'result',
    is_error: true,
    result: 'Failed to authenticate. API Error: 401 authentication_error · Please run /login',
  }) + '\\n');
  process.exit(1);
}

if (prompt.includes('TRIGGER_QUOTA_ERR')) {
  process.stdout.write(JSON.stringify({
    type: 'result',
    is_error: true,
    result: 'Claude AI usage limit reached. Resets in 1h30m (429)',
  }) + '\\n');
  process.exit(1);
}

if (prompt.includes('TRIGGER_MODEL_ERR')) {
  process.stderr.write("not_found_error: model 'claude-nonexistent' does not exist\\n");
  process.exit(1);
}

if (prompt.includes('TRIGGER_TIMEOUT_ERR')) {
  setTimeout(() => {}, 10_000);
} else if (prompt.includes('TRIGGER_GENERIC_ERR')) {
  process.stderr.write('unexpected internal crash\\n');
  process.exit(2);
} else {
  process.stdout.write(JSON.stringify({
    type: 'result',
    is_error: false,
    session_id: 'fresh111-2222-4333-8444-555555555555',
    result: '全新会话恢复成功：' + prompt,
    usage: { input_tokens: 90, cache_read_input_tokens: 10, output_tokens: 15 },
  }) + '\\n');
}
`
  );

  const recovered = await claudeAdapter.runTurn({
    promptText: 'SHORT_RESUME_PROMPT',
    conversationId: 'dead0000-0000-4000-8000-000000000001',
    freshPrompt: 'FULL_FRESH_CONTEXT_PROMPT',
    botRoot: sb.botDir,
    env: sb.env(),
    rawConfig: { default_brain: 'agy', allowed_brains: ['agy', 'claude'] },
  });

  assert.equal(recovered.conversationId, 'fresh111-2222-4333-8444-555555555555');
  assert.deepEqual(recovered.tags, ['Claude']);
  assert.equal(recovered.reply, `${CONVERSATION_LOST_NOTICE}\n\n全新会话恢复成功：FULL_FRESH_CONTEXT_PROMPT`);

  const callsAfterRecover = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(callsAfterRecover.length, 2);
  assert.ok(callsAfterRecover[0].args.includes('--resume'));
  assert.equal(callsAfterRecover[0].prompt, 'SHORT_RESUME_PROMPT');
  assert.equal(callsAfterRecover[1].args.includes('--resume'), false);
  assert.equal(callsAfterRecover[1].prompt, 'FULL_FRESH_CONTEXT_PROMPT');

  await assert.rejects(
    () => claudeAdapter.runTurn({ promptText: 'TRIGGER_AUTH_ERR', botRoot: sb.botDir, env: sb.env() }),
    (err) => err.agentFailure === 'auth'
  );

  await assert.rejects(
    () => claudeAdapter.runTurn({ promptText: 'TRIGGER_QUOTA_ERR', botRoot: sb.botDir, env: sb.env() }),
    (err) => err.agentFailure === 'quota'
  );
  const recordedQuota = readStateAt('claude_quota', sb.botDir);
  assert.ok(recordedQuota.hit_at > 0);
  assert.ok(recordedQuota.resets_at > recordedQuota.hit_at);

  writeStateAt('brain', {
    claude_model: 'claude-nonexistent',
    claude_model_name: 'Claude Nonexistent',
  }, sb.botDir);
  await assert.rejects(
    () => claudeAdapter.runTurn({ promptText: 'TRIGGER_MODEL_ERR', botRoot: sb.botDir, env: sb.env() }),
    (err) => err.agentFailure === 'model' && err.chosenModel?.id === 'claude-nonexistent'
  );

  await assert.rejects(
    () => claudeAdapter.runTurn({
      promptText: 'TRIGGER_TIMEOUT_ERR',
      botRoot: sb.botDir,
      env: sb.env({ ROUTINE_AGENT_TIMEOUT_MS: '80' }),
    }),
    (err) => err.agentFailure === 'timeout'
  );

  await assert.rejects(
    () => claudeAdapter.runTurn({
      promptText: 'TRIGGER_GENERIC_ERR',
      conversationId: 'keep0000-0000-4000-8000-000000000002',
      freshPrompt: 'SHOULD_NOT_RETRY_ON_GENERIC_CRASH',
      botRoot: sb.botDir,
      env: sb.env(),
    }),
    (err) => err.agentFailure === 'error'
  );

  saveTurnConversation(
    { brain: 'claude', conversationId: 'aaaa1111-2222-4333-8444-555555555555', contextTokens: 85_000 },
    { useMainConversation: true, sameGeneration: true, currentConvId: null, memoryHash: 'h1', botRoot: sb.botDir }
  );
  const claudeState = readStateAt('claude', sb.botDir);
  assert.equal(claudeState.conversation_id, 'aaaa1111-2222-4333-8444-555555555555');
  assert.equal(claudeState.conversation_tokens, 85_000);

  const rotated = selectTurnConversation({
    brainId: 'claude',
    useMainConversation: true,
    sideConversation: { epoch: -1, generation: 0, id: null, running: false },
    sideEpoch: -1,
    generation: 0,
    botRoot: sb.botDir,
  });
  assert.equal(rotated.currentConvId, null);
});

test('Claude commands, model/effort menus, custom settings.json model priority, hidden disabled brains, session_cleanup, and shared auth sync work end-to-end', async (t) => {
  const sb = createSandboxEnv({ botName: 'menu-auth-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  assert.deepEqual(brainMenuItems(), [{ brain: 'agy' }, { brain: 'codex' }]);
  assert.ok(MENU_KINDS.includes('claude_model'));
  assert.ok(MENU_KINDS.includes('claude_effort'));

  assert.deepEqual(parseBrainCommand('用 claude 总结这段话'), {
    kind: 'once',
    brain: 'claude',
    prompt: '总结这段话',
  });
  assert.deepEqual(parseBrainCommand('让 claude 翻译成英文'), {
    kind: 'once',
    brain: 'claude',
    prompt: '翻译成英文',
  });
  assert.deepEqual(parseBrainCommand('claude: 检查这段配置'), {
    kind: 'once',
    brain: 'claude',
    prompt: '检查这段配置',
  });
  assert.deepEqual(parseBrainCommand('用 agy 查一下'), {
    kind: 'once',
    brain: 'agy',
    prompt: '查一下',
  });
  assert.deepEqual(parseBrainCommand('用默认大脑 查一下'), {
    kind: 'once',
    brain: 'default',
    prompt: '查一下',
  });
  assert.deepEqual(parseBrainCommand('切到 claude'), { kind: 'switch', brain: 'claude' });
  assert.deepEqual(parseBrainCommand('换成 claude'), { kind: 'switch', brain: 'claude' });
  assert.deepEqual(parseBrainCommand('用 claude 回答'), { kind: 'switch', brain: 'claude' });
  assert.deepEqual(parseBrainCommand('切回来'), { kind: 'back_default' });
  assert.deepEqual(parseBrainCommand('切回默认'), { kind: 'reset' });
  assert.deepEqual(parseBrainCommand('claude 模型'), { kind: 'claude_model_menu' });
  assert.deepEqual(parseBrainCommand('claude 推理'), { kind: 'claude_effort_menu' });

  const blockedOnce = resolveTurnBrain({
    messageText: '用 claude 你好',
    rawConfig: { allowed_brains: ['agy'] },
    brainState: { mode: 'agy' },
  });
  assert.equal(blockedOnce.blockedReply, NO_CLAUDE_MESSAGE);

  const claudeSettingsDir = path.join(sb.tmpDir, '.claude');
  fs.mkdirSync(claudeSettingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeSettingsDir, 'settings.json'),
    JSON.stringify({ model: 'custom-sonnet-gateway', effortLevel: 'max' }),
    'utf8'
  );
  const catalog = await listClaudeModels({ botRoot: sb.botDir, env: sb.env() });
  assert.equal(catalog.ok, true);
  assert.equal(catalog.models[0].id, 'custom-sonnet-gateway');
  assert.equal(catalog.models[1].id, 'claude-sonnet-4-6');
  assert.equal(catalog.defaultEffort, 'max');

  const multiConfig = { default_brain: 'agy', allowed_brains: ['agy', 'claude'] };
  const agyOnlyConfig = { default_brain: 'agy', allowed_brains: ['agy'] };

  const agyOnlyBrainMenu = await brainCommandReply(
    parseBrainCommand('大脑'),
    null,
    agyOnlyConfig,
    { botRoot: sb.botDir, env: sb.env() }
  );
  assert.match(agyOnlyBrainMenu, /Antigravity/);
  assert.doesNotMatch(agyOnlyBrainMenu, /Claude/);
  assert.doesNotMatch(agyOnlyBrainMenu, /GPT/);

  const multiBrainMenu = await brainCommandReply(
    parseBrainCommand('大脑'),
    null,
    multiConfig,
    { botRoot: sb.botDir, env: sb.env() }
  );
  assert.match(multiBrainMenu, /1\. Antigravity/);
  assert.match(multiBrainMenu, /2\. Claude/);
  assert.doesNotMatch(multiBrainMenu, /GPT/);

  const modelMenuReply = await brainCommandReply(
    parseBrainCommand('claude 模型'),
    null,
    multiConfig,
    { botRoot: sb.botDir, env: sb.env() }
  );
  assert.match(modelMenuReply, /Claude 能用的模型/);
  assert.match(modelMenuReply, /1\. custom-sonnet-gateway/);
  assert.match(modelMenuReply, /3\. Claude Opus 4\.6/);

  const pickModel = menuPick('3', readStateAt('brain', sb.botDir));
  const pickedModelReply = await brainCommandReply(null, pickModel, multiConfig, { botRoot: sb.botDir, env: sb.env() });
  assert.match(pickedModelReply, /Claude Opus 4\.6/);
  const afterModelState = readStateAt('brain', sb.botDir);
  assert.equal(afterModelState.mode, 'claude');
  assert.deepEqual(chosenClaudeModel(afterModelState), { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' });

  const effortMenuReply = await brainCommandReply(
    parseBrainCommand('推理'),
    null,
    multiConfig,
    { botRoot: sb.botDir, env: sb.env() }
  );
  assert.match(effortMenuReply, /Claude 的推理强度/);
  assert.equal(CLAUDE_EFFORT_LEVELS.length, 4);

  const pickEffort = menuPick('4', readStateAt('brain', sb.botDir));
  const pickedEffortReply = await brainCommandReply(null, pickEffort, multiConfig, { botRoot: sb.botDir, env: sb.env() });
  assert.match(pickedEffortReply, /最高/);
  const afterEffortState = readStateAt('brain', sb.botDir);
  assert.equal(afterEffortState.mode, 'claude');
  assert.equal(chosenClaudeEffort(afterEffortState), 'max');

  sb.createFakeBinary('agy', `process.stdout.write('Gemini Models\\tWeekly Limit Remaining\\t80%\\t2026-12-20T00:00:00Z\\n');`);
  sb.createFakeBinary('claude', `process.exit(0);`);
  const quotaMulti = await quotaCommandReply(afterEffortState, multiConfig, { botRoot: sb.botDir, env: sb.env() });
  assert.match(quotaMulti, /【默认大脑 Antigravity】/);
  assert.match(quotaMulti, /【Claude】/);
  assert.doesNotMatch(quotaMulti, /【GPT】/);
  assert.match(quotaMulti, /现在用的是 Claude。$/);

  const quotaAgyOnly = await quotaCommandReply(afterEffortState, agyOnlyConfig, { botRoot: sb.botDir, env: sb.env() });
  assert.doesNotMatch(quotaAgyOnly, /【Claude】/);
  assert.doesNotMatch(quotaAgyOnly, /【GPT】/);

  const activeUuid = '11112222-3333-4444-8555-666677778888';
  const expiredUuid = '99998888-7777-4666-8555-444433332222';
  const recentUuid = 'aaaa0000-1111-4222-8333-444455556666';
  writeStateAt('claude', { conversation_id: activeUuid }, sb.botDir);

  const projDir = path.join(sb.tmpDir, '.claude', 'projects', '-tmp-demo-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const credFile = path.join(sb.tmpDir, '.claude', '.credentials.json');
  const localSettingsFile = path.join(sb.tmpDir, '.claude', 'settings.local.json');
  fs.writeFileSync(credFile, '{"claudeAiOauth":{"accessToken":"tok"}}', 'utf8');
  fs.writeFileSync(localSettingsFile, '{"model":"claude-sonnet-4-6"}', 'utf8');

  const activePath = path.join(projDir, `${activeUuid}.jsonl`);
  const expiredPath = path.join(projDir, `${expiredUuid}.jsonl`);
  const recentPath = path.join(projDir, `${recentUuid}.jsonl`);
  fs.writeFileSync(activePath, '{"type":"system"}\n', 'utf8');
  fs.writeFileSync(expiredPath, '{"type":"system"}\n', 'utf8');
  fs.writeFileSync(recentPath, '{"type":"system"}\n', 'utf8');

  const oldDate = new Date(Date.now() - 20 * 86400_000);
  fs.utimesSync(activePath, oldDate, oldDate);
  fs.utimesSync(expiredPath, oldDate, oldDate);
  fs.utimesSync(credFile, oldDate, oldDate);

  const keepIds = referencedIds(sb.botDir);
  assert.equal(keepIds.has(activeUuid), true);

  const cleaned = cleanupOldSessions({
    botRoot: sb.botDir,
    home: sb.tmpDir,
    keepIds,
    days: 14,
    dryRun: false,
  });
  assert.equal(cleaned.claude, 1);
  assert.equal(fs.existsSync(expiredPath), false);
  assert.equal(fs.existsSync(activePath), true);
  assert.equal(fs.existsSync(recentPath), true);
  assert.equal(fs.existsSync(credFile), true);
  assert.equal(fs.existsSync(localSettingsFile), true);
  assert.match(describeCleanup(cleaned), /Claude 旧会话 1 个/);

  assert.ok(CREDENTIAL_SPECS.claude);
  assert.equal(CREDENTIAL_SPECS.claude.primary, '.claude/.credentials.json');

  const repoDir = path.join(sb.tmpDir, 'auth-repo');
  const botsDir = path.join(repoDir, 'bots');
  const starterDir = path.join(botsDir, 'starter-bot');
  const rootHome = path.join(sb.tmpDir, 'auth-root-home');
  const homeBaseDir = path.join(sb.tmpDir, 'auth-sandbox-homes');
  const systemHomeDir = path.join(sb.tmpDir, 'auth-system-homes');
  const systemdDir = path.join(sb.tmpDir, 'auth-systemd');
  const sharedAuthDir = path.join(sb.tmpDir, 'auth-shared');
  const alertConfigPath = path.join(sb.tmpDir, 'auth-etc', 'alert.json');

  fs.mkdirSync(starterDir, { recursive: true });
  fs.mkdirSync(path.join(rootHome, '.claude'), { recursive: true });
  fs.mkdirSync(homeBaseDir, { recursive: true });
  fs.mkdirSync(systemHomeDir, { recursive: true });
  fs.mkdirSync(systemdDir, { recursive: true });

  const realStarter = path.join(REPO_ROOT, 'bots', 'starter-bot');
  for (const entry of fs.readdirSync(realStarter, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === 'config.json') continue;
    fs.copyFileSync(path.join(realStarter, entry.name), path.join(starterDir, entry.name));
  }

  const adminPaths = {
    repoDir,
    botsDir,
    alertConfigPath,
    rootHome,
    homeBaseDir,
    systemHomeDir,
    systemdDir,
    sharedAuthDir,
    ...(typeof process.getuid === 'function' && process.getuid() === 0 ? { authGroup: 'root' } : {}),
  };

  addBot({ name: 'admin-bot', ...adminPaths });
  addBot({ name: 'member-bot', ...adminPaths });

  const toggledUser = setBotBrains({ name: 'member-bot', enable: 'claude', ...adminPaths });
  assert.equal(toggledUser.role, 'user');
  assert.deepEqual(toggledUser.allowedBrains, ['agy', 'claude']);

  const toggledAdmin = setBotBrains({ name: 'admin-bot', enable: 'claude', defaultBrain: 'claude', ...adminPaths });
  assert.equal(toggledAdmin.role, 'admin');
  assert.equal(toggledAdmin.defaultBrain, 'claude');
  assert.deepEqual(toggledAdmin.allowedBrains, ['agy', 'claude']);

  fs.writeFileSync(path.join(rootHome, '.claude', '.credentials.json'), '{"claudeAiOauth":{"token":"shared-1"}}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(rootHome, '.claude', 'settings.json'), '{"model":"claude-sonnet-4-6"}\n', { mode: 0o600 });

  const syncRes = syncAuth({ brain: 'claude', all: true, ...adminPaths });
  assert.equal(syncRes.synced.length, 2);

  const canonicalCred = path.join(sharedAuthDir, 'claude', '.credentials.json');
  const memberCred = path.join(homeBaseDir, 'member-bot', '.claude', '.credentials.json');
  const rootCred = path.join(rootHome, '.claude', '.credentials.json');

  assert.deepEqual(findRegularFilesNamed(sb.tmpDir, '.credentials.json').filter((p) => p.includes('auth-')), [canonicalCred]);
  assert.equal(fs.lstatSync(rootCred).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(memberCred).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(memberCred), fs.realpathSync(canonicalCred));

  const authReport = listAuth(adminPaths);
  assert.equal(authReport.sharedStore.slots.claude.primary.present, true);
  const doctorReport = runDoctor({ ...adminPaths, envPath: sb.env().PATH });
  assert.equal(doctorReport.ok, true);

  const helpOut = execFileSync(process.execPath, [CLAWBOT_BIN, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /agy\|codex\|claude\|all/);
});

test('live mock-iLink (a): multi-brain bot supports 用 claude one-shot 【Claude】 tag, 切到 claude, --resume UUID persistence, and 切回默认', async (t) => {
  const sb = createSandboxEnv({ botName: 'multi-live-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const agyCapture = path.join(sb.tmpDir, 'multi-agy.jsonl');
  const claudeCapture = path.join(sb.tmpDir, 'multi-claude.jsonl');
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
      webhook_key: 'multi-secret',
      base_url: mockIlink.baseUrl,
      bot_token: 'wx-mul-tok',
      authorized_user_id: 'user_multi_01',
      user_nickname: '主人',
      bot_name: 'multi-live-bot',
      role: 'user',
      default_brain: 'agy',
      allowed_brains: ['agy', 'claude'],
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const ev = JSON.parse(fs.readFileSync(0, 'utf8').trim());
const promptText = ev?.message?.content?.[0]?.text || '';
fs.appendFileSync(${JSON.stringify(agyCapture)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: { status: 'OK', conversation_id: 'agy-multi-conv-1', response: '来自默认大脑的回复', usage: { input_tokens: 100, output_tokens: 10 } },
}) + '\\n');
`
  );

  sb.createFakeBinary(
    'claude',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const ev = JSON.parse(fs.readFileSync(0, 'utf8').trim());
const promptText = ev?.message?.content || '';
fs.appendFileSync(${JSON.stringify(claudeCapture)}, JSON.stringify({ args, isSandbox: process.env.IS_SANDBOX, promptText }) + '\\n', 'utf8');
const rIdx = args.indexOf('--resume');
const sid = rIdx >= 0 ? args[rIdx + 1] : '33334444-5555-4666-8777-888899990000';
const reply = rIdx >= 0 ? '接续会话完成第二点展开' : '这段话的核心是模块化拆分';
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }) + '\\n');
process.stdout.write(JSON.stringify({
  type: 'result',
  is_error: false,
  session_id: sid,
  result: reply,
  usage: { input_tokens: 240, cache_read_input_tokens: 60, output_tokens: 25 },
}) + '\\n');
`
  );

  serverProc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({ ROUTINE_MERGE_TEXT_WAIT_MS: '40', HOME: sb.tmpDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

  const baseUrl = `http://127.0.0.1:${routinePort}`;
  await waitForCondition(async () => {
    try { return (await fetch(`${baseUrl}/health`)).status === 200; } catch { return false; }
  }, { label: 'multi-live-bot /health' });

  await postWebhook(baseUrl, 'multi-secret', {
    message_id: 'm-1',
    from_user_id: 'user_multi_01',
    message_text: '用 claude 总结这段话',
    context_token: 'ctx-m-1',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 1, { label: `turn 1 (${serverLogs})` });
  assert.equal(mockIlink.calls.sendmessage[0].body.msg.item_list[0].text_item.text, '【Claude】这段话的核心是模块化拆分');

  const claudeState1 = readStateAt('claude', sb.botDir);
  assert.equal(claudeState1.conversation_id, '33334444-5555-4666-8777-888899990000');
  assert.equal(claudeState1.conversation_tokens, 300);

  await postWebhook(baseUrl, 'multi-secret', {
    message_id: 'm-2',
    from_user_id: 'user_multi_01',
    message_text: '切到 claude',
    context_token: 'ctx-m-2',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 2, { label: `turn 2 switch (${serverLogs})` });
  assert.match(mockIlink.calls.sendmessage[1].body.msg.item_list[0].text_item.text, /接下来用 Claude 回答/);
  assert.equal(readStateAt('brain', sb.botDir).mode, 'claude');

  await postWebhook(baseUrl, 'multi-secret', {
    message_id: 'm-3',
    from_user_id: 'user_multi_01',
    message_text: '继续展开第二点',
    context_token: 'ctx-m-3',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 3, { label: `turn 3 resumed (${serverLogs})` });
  assert.equal(mockIlink.calls.sendmessage[2].body.msg.item_list[0].text_item.text, '【Claude】接续会话完成第二点展开');

  const claudeCalls = fs.readFileSync(claudeCapture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(claudeCalls.length, 2);
  assert.equal(claudeCalls[0].args.includes('--resume'), false);
  assert.equal(claudeCalls[0].isSandbox, '1');
  assert.ok(claudeCalls[1].args.includes('--resume'));
  assert.equal(claudeCalls[1].args[claudeCalls[1].args.indexOf('--resume') + 1], '33334444-5555-4666-8777-888899990000');
  for (const call of claudeCalls) {
    for (const a of call.args) {
      assert.equal(a.includes('总结这段话'), false);
      assert.equal(a.includes('继续展开第二点'), false);
    }
  }

  await postWebhook(baseUrl, 'multi-secret', {
    message_id: 'm-4',
    from_user_id: 'user_multi_01',
    message_text: '切回默认',
    context_token: 'ctx-m-4',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 4, { label: `turn 4 reset (${serverLogs})` });
  assert.equal(readStateAt('brain', sb.botDir).mode, 'agy');

  await postWebhook(baseUrl, 'multi-secret', {
    message_id: 'm-5',
    from_user_id: 'user_multi_01',
    message_text: '回到默认大脑聊天',
    context_token: 'ctx-m-5',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 5, { label: `turn 5 agy (${serverLogs})` });
  assert.equal(mockIlink.calls.sendmessage[4].body.msg.item_list[0].text_item.text, '来自默认大脑的回复');
});

test('live mock-iLink (b): Claude-only bot runs full WeChat round-trip with agy absent from PATH and zero redundant 【Claude】 prefix', async (t) => {
  const sb = createSandboxEnv({ botName: 'claude-only-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const claudeCapture = path.join(sb.tmpDir, 'claude-only-calls.jsonl');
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
      webhook_key: 'claude-only-secret',
      base_url: mockIlink.baseUrl,
      bot_token: 'wx-cld-tok',
      authorized_user_id: 'user_claude_only',
      user_nickname: '主人',
      bot_name: 'claude-only-bot',
      role: 'admin',
      default_brain: 'claude',
      allowed_brains: ['claude'],
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'claude',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const ev = JSON.parse(fs.readFileSync(0, 'utf8').trim());
const promptText = ev?.message?.content || '';
fs.appendFileSync(${JSON.stringify(claudeCapture)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
const rIdx = args.indexOf('--resume');
const sid = rIdx >= 0 ? args[rIdx + 1] : '77778888-9999-4aaa-8bbb-ccccddddeeee';
process.stdout.write(JSON.stringify({
  type: 'result',
  is_error: false,
  session_id: sid,
  result: rIdx >= 0 ? '第二轮无agy接续回复' : '第一轮无agy默认回复',
  usage: { input_tokens: 150, output_tokens: 20 },
}) + '\\n');
`
  );

  const isolatedBin = path.join(sb.tmpDir, 'isolated-bin');
  fs.mkdirSync(isolatedBin, { recursive: true });
  fs.symlinkSync('/bin/sh', path.join(isolatedBin, 'sh'));
  fs.symlinkSync(path.join(sb.binDir, 'claude'), path.join(isolatedBin, 'claude'));

  const noAgyEnv = {
    ...sb.env({ ROUTINE_MERGE_TEXT_WAIT_MS: '40', HOME: sb.tmpDir }),
    PATH: isolatedBin,
  };
  assert.equal(isExecutableOnPath('agy', noAgyEnv), false);
  assert.equal(isExecutableOnPath('claude', noAgyEnv), true);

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
  }, { label: 'claude-only-bot /health' });

  await postWebhook(baseUrl, 'claude-only-secret', {
    message_id: 'co-1',
    from_user_id: 'user_claude_only',
    message_text: '你好，只有 Claude 的机器能跑吗',
    context_token: 'ctx-co-1',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 1, { label: `co turn 1 (${serverLogs})` });
  assert.equal(mockIlink.calls.sendmessage[0].body.msg.item_list[0].text_item.text, '第一轮无agy默认回复');
  assert.doesNotMatch(mockIlink.calls.sendmessage[0].body.msg.item_list[0].text_item.text, /【Claude】/);

  await postWebhook(baseUrl, 'claude-only-secret', {
    message_id: 'co-2',
    from_user_id: 'user_claude_only',
    message_text: '接着聊第二句',
    context_token: 'ctx-co-2',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 2, { label: `co turn 2 (${serverLogs})` });
  assert.equal(mockIlink.calls.sendmessage[1].body.msg.item_list[0].text_item.text, '第二轮无agy接续回复');

  await postWebhook(baseUrl, 'claude-only-secret', {
    message_id: 'co-3',
    from_user_id: 'user_claude_only',
    message_text: '额度',
    context_token: 'ctx-co-3',
  });
  await waitForCondition(() => mockIlink.calls.sendmessage.length >= 3, { label: `co quota (${serverLogs})` });
  const quotaText = mockIlink.calls.sendmessage[2].body.msg.item_list[0].text_item.text;
  assert.match(quotaText, /【默认大脑 Claude】/);
  assert.doesNotMatch(quotaText, /Antigravity/);
  assert.doesNotMatch(quotaText, /GPT/);

  const calls = fs.readFileSync(claudeCapture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes('--resume'));
  assert.equal(calls[1].args[calls[1].args.indexOf('--resume') + 1], '77778888-9999-4aaa-8bbb-ccccddddeeee');
});

test('live mock-iLink (c): switch-off guard blocks 用 claude 你好 and 切到 claude with zero claude spawns', async (t) => {
  const sb = createSandboxEnv({ botName: 'guarded-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const claudeSentinel = path.join(sb.tmpDir, 'claude-spawned.sentinel');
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
      webhook_key: 'guarded-secret',
      base_url: mockIlink.baseUrl,
      bot_token: 'wx-grd-tok',
      authorized_user_id: 'user_guarded_01',
      user_nickname: '主人',
      bot_name: 'guarded-bot',
      role: 'user',
      allowed_brains: ['agy'],
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'profile.json'),
    JSON.stringify({
      role: 'admin',
      default_brain: 'claude',
      allowed_brains: ['agy', 'claude'],
    }),
    'utf8'
  );

  sb.createFakeBinary('claude', `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(claudeSentinel)}, '1'); process.exit(1);`);
  sb.createFakeBinary('agy', `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(agySentinel)}, '1'); process.exit(1);`);

  serverProc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({ ROUTINE_MERGE_TEXT_WAIT_MS: '40', HOME: sb.tmpDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

  const baseUrl = `http://127.0.0.1:${routinePort}`;
  await waitForCondition(async () => {
    try { return (await fetch(`${baseUrl}/health`)).status === 200; } catch { return false; }
  }, { label: 'guarded-bot /health' });

  const phrases = ['用 claude 你好', '切到 claude', 'claude: 你好', 'claude 模型'];
  for (const [i, phrase] of phrases.entries()) {
    const res = await postWebhook(baseUrl, 'guarded-secret', {
      message_id: `g-${i + 1}`,
      from_user_id: 'user_guarded_01',
      message_text: phrase,
      context_token: `ctx-g-${i + 1}`,
    });
    assert.equal(res.status, 200);
    await waitForCondition(() => mockIlink.calls.sendmessage.length >= i + 1, {
      label: `guarded phrase ${phrase} (${serverLogs})`,
    });
    assert.equal(mockIlink.calls.sendmessage[i].body.msg.item_list[0].text_item.text, NO_CLAUDE_MESSAGE);
  }

  assert.equal(fs.existsSync(claudeSentinel), false);
  assert.equal(fs.existsSync(agySentinel), false);
});
