import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';
import {
  MAX_DAILY_EVENTS_BYTES,
  MAX_EVENT_LINE_BYTES,
  MAX_FIELD_CHARS,
  TELEMETRY_KINDS,
  appendTelemetryEvent,
  collectPostTurnEvents,
  detectUserCorrection,
  flushPendingTelemetry,
  getDailyEventsPath,
  readDailyTelemetryEvents,
  recordSlowTask90s,
  recordUndoFeedback,
  resetTelemetryOffsets,
  schedulePostTurnTelemetry,
  scrubTelemetryText,
} from '../core/telemetry.js';
import { runVerifyClawbot } from '../scripts/verify_clawbot.mjs';
import {
  approveProposalByIndex,
  handleManagedProposalRequest,
  rejectProposalByIndex,
  writeProposalFile,
} from '../core/routine/proposals.js';
import { buildPrioritizedChunkOrder } from '../core/scheduler.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTINE_SERVER_PATH = path.join(REPO_ROOT, 'core', 'routine_server.js');
const MONITOR_PATH = path.join(REPO_ROOT, 'core', 'monitor.js');
const SCHEDULER_URL = pathToFileURL(path.join(REPO_ROOT, 'core', 'scheduler.js')).href;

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

test('scrubTelemetryText strips Bearer, bot_token, webhook_key, Cookie, provider API keys, 11-digit phones, and >=32-char opaque tokens while preserving topic paths and 300-char cap', () => {
  const raw = [
    'Auth: Authorization: Bearer secret-bearer-token-xyz',
    'inline Bearer second-bearer-999',
    `cfg {"bot_token":"${'wx-secret-' + 'bot-tok-123'}","webhook_key":"${'wh-secret-' + 'key-456'}"}`,
    `hdr Cookie: ${'SESS' + 'DATA'}=sessdataSecret888; bili_jct=csrf999`,
    'Set-Cookie: sid=setCookieVal123; HttpOnly',
    `openai=${'sk-proj-' + 'OpenAiSecretKey1234567890'}`,
    `google=${'AIzaSy' + 'GoogleSecretKey1234567890abcd'}`,
    `github=${'ghp_' + 'GithubSecretToken1234567890abcdef'}`,
    `mobile=+86 ${'13912' + '345678'} ts=1735000000123`,
    'hex=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'b64=YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkw==',
    'path=data/memory/topics/short_drama.md',
  ].join(' | ');

  const scrubbed = scrubTelemetryText(raw, 1000);
  const forbiddenLiterals = [
    'secret-bearer-token-xyz',
    'second-bearer-999',
    'wx-secret-bot-tok-123',
    'wh-secret-key-456',
    'sessdataSecret888',
    'setCookieVal123',
    ('sk-proj-' + 'OpenAiSecretKey1234567890'),
    ('AIzaSy' + 'GoogleSecretKey1234567890abcd'),
    ('ghp_' + 'GithubSecretToken1234567890abcdef'),
    ('13912' + '345678'),
    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkw',
  ];

  for (const secret of forbiddenLiterals) {
    assert.equal(scrubbed.includes(secret), false, `Expected "${secret}" to be scrubbed from: ${scrubbed}`);
  }

  // 13-digit epoch ms timestamp and relative topic path must remain intact
  assert.equal(scrubbed.includes('1735000000123'), true);
  assert.equal(scrubbed.includes('data/memory/topics/short_drama.md'), true);

  // Default 300-char field cap (both UTF-16 length and Unicode code points)
  const overlong = '中文超长日志内容测试段落'.repeat(60);
  const capped = scrubTelemetryText(overlong);
  assert.ok(capped.length <= MAX_FIELD_CHARS);
  assert.ok([...capped].length <= MAX_FIELD_CHARS);
});

test('appendTelemetryEvent enforces valid kind enum, <= 2048 UTF-8 byte line limit, and 512 KiB daily file cap with zero plaintext leak', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(() => sb.cleanup());

  assert.throws(
    () => appendTelemetryEvent(sb.botDir, { kind: 'unknown_kind', summary: 'bad' }),
    /Invalid TelemetryEvent kind/
  );

  for (const kind of TELEMETRY_KINDS) {
    assert.equal(typeof kind, 'string');
  }

  // Negative control: oversized multi-byte Chinese fields + embedded secrets must fit <= 2048 bytes and scrub secrets
  const hugeChinese = '异常堆栈输出包含敏感令牌信息'.repeat(100);
  const res = appendTelemetryEvent(sb.botDir, {
    day: '2026-11-21',
    turn_id: 'turn-cap-01',
    brain: 'agy',
    kind: 'tool_error',
    summary: `${hugeChinese} Bearer leak-tok-001`,
    detail: {
      field_a: `${hugeChinese} ${'sk-proj-' + 'SecretAlpha123456789'}`,
      field_b: `${hugeChinese} Cookie: ${'SESS' + 'DATA'}=SecretCookieBeta999`,
      field_c: `${hugeChinese} bot_token=SecretBotGamma777`,
      field_d: `${hugeChinese} ${'13800' + '138000'}`,
    },
  });

  assert.equal(res.written, true);
  assert.ok(res.byteLength <= MAX_EVENT_LINE_BYTES, `Expected line <= ${MAX_EVENT_LINE_BYTES} bytes, got ${res.byteLength}`);

  const rawDisk = fs.readFileSync(res.filePath, 'utf8');
  assert.equal(rawDisk.includes('leak-tok-001'), false);
  assert.equal(rawDisk.includes('SecretAlpha123456789'), false);
  assert.equal(rawDisk.includes('SecretCookieBeta999'), false);
  assert.equal(rawDisk.includes('SecretBotGamma777'), false);
  assert.equal(rawDisk.includes('13800' + '138000'), false);

  const parsed = readDailyTelemetryEvents(sb.botDir, '2026-11-21');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].kind, 'tool_error');

  // Verify 512 KiB daily file cap enforcement
  const capDay = '2026-11-22';
  const filler = '常规侧车事件摘要用于验证每日五百一十二千字节封顶保护 '.repeat(10);
  let accepted = 0;
  let capHit = null;
  for (let i = 0; i < 1200; i++) {
    const r = appendTelemetryEvent(sb.botDir, {
      day: capDay,
      turn_id: `t-${i}`,
      brain: 'agy',
      kind: 'tool_error',
      summary: filler,
      detail: { a: filler, b: filler, idx: i },
    });
    if (!r.written) {
      capHit = r;
      break;
    }
    accepted += 1;
  }

  assert.ok(accepted > 200, 'Expected multiple hundred events written before hitting 512 KiB cap');
  assert.ok(capHit !== null, 'Expected 512 KiB daily cap to stop unbounded growth');
  assert.equal(capHit.reason, 'daily_cap_exceeded');

  const capFilePath = getDailyEventsPath({ botRoot: sb.botDir, day: capDay });
  const finalSize = fs.statSync(capFilePath).size;
  assert.ok(finalSize <= MAX_DAILY_EVENTS_BYTES, `Expected file size <= ${MAX_DAILY_EVENTS_BYTES}, got ${finalSize}`);
});

test('collectPostTurnEvents extracts agy and codex tool_error, topic_miss, brain_failover, and incremental per-conversation offsets', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(() => sb.cleanup());
  resetTelemetryOffsets();

  const day = '2026-11-23';

  // 1. agy transcript: Turn 1 has exit_code: 2, unmounted ops.md read, and already-mounted health.md read
  const agyConv = 'agy-conv-001';
  const agyTrPath = path.join(
    sb.tmpDir,
    '.gemini',
    'antigravity-cli',
    'brain',
    agyConv,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  fs.mkdirSync(path.dirname(agyTrPath), { recursive: true });
  fs.writeFileSync(
    agyTrPath,
    [
      JSON.stringify({
        type: 'TOOL_CALL',
        tool_calls: [
          { name: 'read_file', args: { Path: 'data/memory/topics/health.md' } },
          { name: 'read_file', args: { Path: '/tmp/bot/data/memory/topics/ops.md' } },
        ],
      }),
      JSON.stringify({
        type: 'GENERIC',
        tool_name: 'run_command',
        exit_code: 0,
        content: 'clean step',
      }),
      JSON.stringify({
        type: 'GENERIC',
        tool_name: 'run_command',
        exit_code: 2,
        content: 'deploy script failed with Bearer secret-agy-tok',
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const agyTurn1 = await collectPostTurnEvents({
    botRoot: sb.botDir,
    brainId: 'agy',
    requestedBrainId: 'agy',
    conversationId: agyConv,
    preloadedTopics: ['health.md'],
    userMessage: '帮我查一下网关证书轮换步骤 bot_token=secret123',
    day,
    env: { HOME: sb.tmpDir },
  });

  assert.equal(agyTurn1.events.length, 2);
  const agyErr = agyTurn1.events.find((e) => e.kind === 'tool_error');
  const agyMiss = agyTurn1.events.find((e) => e.kind === 'topic_miss');
  assert.equal(agyErr?.detail?.exit_code, 2);
  assert.equal(String(agyErr?.detail?.output).includes('secret-agy-tok'), false);
  assert.equal(agyMiss?.detail?.topic_file, 'ops.md');
  assert.equal(String(agyMiss?.detail?.user_message).includes('网关证书轮换步骤'), true);
  assert.equal(String(agyMiss?.detail?.user_message).includes('secret123'), false);

  // Turn 2 on same agy conversation: appending exit_code: 0 must NOT re-emit Turn 1's events
  fs.appendFileSync(
    agyTrPath,
    `${JSON.stringify({ type: 'GENERIC', exit_code: 0, content: 'turn 2 ok' })}\n`,
    'utf8'
  );
  const agyTurn2 = await collectPostTurnEvents({
    botRoot: sb.botDir,
    brainId: 'agy',
    requestedBrainId: 'agy',
    conversationId: agyConv,
    preloadedTopics: ['health.md'],
    userMessage: '继续下一步',
    day,
    env: { HOME: sb.tmpDir },
  });
  assert.equal(agyTurn2.events.length, 0);

  // 2. codex rollout session under <HOME>/.codex-clawbot/sessions/YYYY/MM/DD/rollout-*-<cid>.jsonl + brain_failover
  const codexThread = 'thread-codex-77';
  const codexRolloutDir = path.join(sb.tmpDir, '.codex-clawbot', 'sessions', '2026', '11', '23');
  fs.mkdirSync(codexRolloutDir, { recursive: true });
  const codexRolloutPath = path.join(codexRolloutDir, `rollout-20261123-090000-${codexThread}.jsonl`);
  fs.writeFileSync(
    codexRolloutPath,
    [
      JSON.stringify({
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            command: 'cat data/memory/topics/finance.md && cat data/memory/topics/health.md',
            parsed_cmd: 'cat data/memory/topics/finance.md',
            exit_code: 127,
            aggregated_output: `command failed ${'sk-proj-' + 'CodexLeakKey123456789'}`,
          },
        },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const codexTurn = await collectPostTurnEvents({
    botRoot: sb.botDir,
    brainId: 'codex',
    requestedBrainId: 'agy',
    conversationId: codexThread,
    preloadedTopics: ['health.md'],
    userMessage: '算一下上季度预算回款明细',
    turnResult: {
      brain: 'codex',
      conversationId: codexThread,
      failover: { from: 'agy', to: 'codex', reason: 'agy_quota', pre_skipped: true },
    },
    day,
    env: { HOME: sb.tmpDir },
  });

  assert.equal(codexTurn.events.length, 3);
  assert.ok(codexTurn.events.some((e) => e.kind === 'brain_failover' && e.detail.from === 'agy' && e.detail.to === 'codex'));
  const codexErr = codexTurn.events.find((e) => e.kind === 'tool_error');
  const codexMiss = codexTurn.events.find((e) => e.kind === 'topic_miss');
  assert.equal(codexErr?.detail?.exit_code, 127);
  assert.equal(String(codexErr?.detail?.output).includes('CodexLeakKey123456789'), false);
  assert.equal(codexMiss?.detail?.topic_file, 'finance.md');
  assert.equal(String(codexMiss?.detail?.user_message).includes('上季度预算回款明细'), true);
});

test('dialogue cues validate user_correction 10-minute window (with negative controls), undo_feedback, slow_task_90s, and live routine_server slow handoff', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(() => sb.cleanup());

  const now = 1_760_000_000_000;

  // Positive: within 10 minutes + explicit correction cue
  const hit1 = detectUserCorrection({
    botRoot: sb.botDir,
    userMessage: '不对，别发链接直接给结论',
    nowMs: now,
    priorBotReplyAt: now - 3 * 60_000,
  });
  assert.equal(hit1.matched, true);

  const hit2 = detectUserCorrection({
    botRoot: sb.botDir,
    userMessage: '说了多少次不要用英文发总结',
    nowMs: now,
    priorBotReplyAt: now - 9 * 60_000,
  });
  assert.equal(hit2.matched, true);

  // Negative control 1: > 10 minutes after prior bot reply
  const stale = detectUserCorrection({
    botRoot: sb.botDir,
    userMessage: '不对，重来',
    nowMs: now,
    priorBotReplyAt: now - 11 * 60_000,
  });
  assert.equal(stale.matched, false);

  // Negative control 2: no prior bot reply
  const noPrior = detectUserCorrection({
    botRoot: sb.botDir,
    userMessage: '错了，重新发',
    nowMs: now,
    priorBotReplyAt: 0,
  });
  assert.equal(noPrior.matched, false);

  // Negative control 3: "不对劲" is not an explicit correction to the bot
  const nonCorrection = detectUserCorrection({
    botRoot: sb.botDir,
    userMessage: '不对劲，服务器磁盘好像快满了',
    nowMs: now,
    priorBotReplyAt: now - 30_000,
  });
  assert.equal(nonCorrection.matched, false);

  // schedulePostTurnTelemetry + flushPendingTelemetry deterministic flush
  schedulePostTurnTelemetry(() =>
    recordUndoFeedback({
      botRoot: sb.botDir,
      userMessage: '撤销 2',
      undoneItems: [{ n: 2, label: '专题「运维」调整了关键词' }],
      day: '2026-11-24',
    })
  );
  schedulePostTurnTelemetry(() =>
    recordSlowTask90s({
      botRoot: sb.botDir,
      userMessage: '全量生成年度汇总报告 Bearer should-be-scrubbed',
      brain: 'agy',
      softTimeoutMs: 90_000,
      taskLabel: '任务#abcd1234',
      day: '2026-11-24',
    })
  );
  await flushPendingTelemetry();

  const recorded = readDailyTelemetryEvents(sb.botDir, '2026-11-24');
  assert.equal(recorded.length, 2);
  assert.ok(recorded.some((e) => e.kind === 'undo_feedback'));
  const slowEv = recorded.find((e) => e.kind === 'slow_task_90s');
  assert.ok(slowEv);
  assert.equal(String(slowEv.detail?.user_message).includes('should-be-scrubbed'), false);

  // Live routine_server slow_task_90s integration with accelerated ROUTINE_SOFT_TIMEOUT_MS
  const ilinkMessages = [];
  const ilinkSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === '/ilink/bot/sendmessage') ilinkMessages.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ret: 0, typing_ticket: 'tk-slow' }));
  });
  await new Promise((r) => ilinkSrv.listen(0, '127.0.0.1', r));
  const ilinkPort = ilinkSrv.address().port;
  const routinePort = await getFreePort();

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      port: routinePort,
      webhook_key: 'wh-slow',
      base_url: `http://127.0.0.1:${ilinkPort}`,
      bot_token: 'wx-slow',
      authorized_user_id: 'user_001',
      user_nickname: '用户',
      bot_name: '小助理',
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'agy',
    `await new Promise((r) => setTimeout(r, 260));
process.stdout.write(JSON.stringify({
  event: 'result',
  result: { status: 'OK', conversation_id: 'conv-slow-01', response: '后台慢任务已完成' }
}) + '\\n');
`
  );

  const proc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({
      ROUTINE_MERGE_TEXT_WAIT_MS: '15',
      ROUTINE_SOFT_TIMEOUT_MS: '80',
      ROUTINE_PUSH_MIN_INTERVAL_MS: '10',
      CLAWBOT_MEMORY_MODE: 'off',
      HOME: sb.tmpDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const deadline = Date.now() + 6000;
    for (;;) {
      try {
        const h = await fetch(`http://127.0.0.1:${routinePort}/health`);
        if (h.status === 200) break;
      } catch {}
      if (Date.now() > deadline) throw new Error('routine_server slow test failed to start');
      await new Promise((r) => setTimeout(r, 15));
    }

    const postRes = await fetch(`http://127.0.0.1:${routinePort}/webhook/wechat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wh-slow' },
      body: JSON.stringify({
        message_id: 'msg-slow-1',
        from_user_id: 'user_001',
        message_text: '请执行深度仓库静态审计任务',
        context_token: 'ctx-slow-1',
      }),
    });
    assert.equal(postRes.status, 200);

    const histDir = path.join(sb.botDir, 'data', 'history');
    const waitEnd = Date.now() + 6000;
    let foundSlow = false;
    while (Date.now() < waitEnd) {
      if (ilinkMessages.length >= 2 && fs.existsSync(histDir)) {
        const files = fs.readdirSync(histDir).filter((f) => f.startsWith('events_') && f !== 'events_2026-11-24.jsonl');
        for (const f of files) {
          const content = fs.readFileSync(path.join(histDir, f), 'utf8');
          if (content.includes('"slow_task_90s"')) foundSlow = true;
        }
        if (foundSlow) break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(foundSlow, true, 'Expected live routine_server slow handoff to emit slow_task_90s event');
  } finally {
    await new Promise((resolve) => {
      proc.once('close', () => resolve());
      proc.kill('SIGTERM');
    });
    await new Promise((r) => ilinkSrv.close(r));
  }
});

test('scheduler runNightlyConsolidation preserves earliest chunks across 12-chunk day via chunk_cursor continuation and prioritizes event-overlapping chunks', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(() => sb.cleanup());

  const targetDay = '2026-11-25';
  const agyPromptsFile = path.join(sb.tmpDir, 'consolidation-chunks.jsonl');
  const driverPath = path.join(sb.tmpDir, 'run-12-chunks.mjs');

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      bot_name: '小助理',
      user_nickname: '用户',
      authorized_user_id: 'user_001',
      bot_token: 'wx-tok-01',
      webhook_key: 'wh-key-01',
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'MEMORY.md'),
    '# 核心档案\n\n- 📌 始终使用中文简洁准确回复\n',
    'utf8'
  );

  // Build 12 distinct chronological chat chunks (with CLAWBOT_CONSOLIDATION_CHUNK_CHARS=300, each ~230-char pair forms 1 chunk)
  const historyDir = path.join(sb.botDir, 'data', 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  const logLines = [];
  for (let i = 0; i < 12; i++) {
    const hh = String(i).padStart(2, '0');
    const tag = `CHUNK_FACT_${String(i + 1).padStart(2, '0')}`;
    const pad = '用于构造跨段边界测试的稳定填充说明文本'.repeat(10);
    logLines.push(`[2026-11-25T${hh}:10:00.000Z] 微信接收 (user_001): 请记住关键事实标记 ${tag} ${pad}`);
    logLines.push(`[2026-11-25T${hh}:10:05.000Z] AI回复(实时): 好的，已记录 ${tag}`);
  }
  fs.writeFileSync(path.join(historyDir, `chat_${targetDay}.log`), `${logLines.join('\n')}\n`, 'utf8');

  // Seed an anomaly event overlapping chunk index 10 (CHUNK_FACT_11 at 10:10:00Z) so chunk 10 must be prioritized into batch 1!
  appendTelemetryEvent(sb.botDir, {
    ts: '2026-11-25T10:10:04.000Z',
    day: targetDay,
    turn_id: 'turn-anom-11',
    brain: 'agy',
    kind: 'topic_miss',
    summary: 'Topic not preloaded: ops.md',
    detail: { topic_file: 'ops.md', user_message: 'CHUNK_FACT_11' },
  });

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = rawStdin ? JSON.parse(rawStdin) : {};
const promptText = inputEvent?.message?.content?.[0]?.text || '';
const tail = promptText.split('【昨天的聊天记录').pop() || '';
const m = tail.match(/CHUNK_FACT_\\d{2}/);
const factTag = m ? m[0] : 'UNKNOWN';
fs.appendFileSync(${JSON.stringify(agyPromptsFile)}, JSON.stringify({ factTag }) + '\\n', 'utf8');

const payload = {
  replace: [],
  insert: [
    { after: 'MEMORY.md', text: '- 归档事实 ' + factTag + '〔11-25〕' }
  ],
  library: [],
  timeline: ['记录 ' + factTag],
  new_topics: []
};

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'conv-12chunk-' + factTag,
    response: JSON.stringify(payload),
    usage: { input_tokens: 200, output_tokens: 60 }
  }
}) + '\\n');
`
  );

  fs.writeFileSync(
    driverPath,
    `import fs from 'node:fs';
import path from 'node:path';
import { runNightlyConsolidation } from ${JSON.stringify(SCHEDULER_URL)};
const statePath = path.join(process.cwd(), 'data', 'state', 'memory_consolidation.json');

await runNightlyConsolidation({ day: ${JSON.stringify(targetDay)} });
const afterBatch1 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const callsAfterBatch1 = fs.readFileSync(${JSON.stringify(agyPromptsFile)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l).factTag);

await runNightlyConsolidation({ day: ${JSON.stringify(targetDay)} });
const afterBatch2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const callsAfterBatch2 = fs.readFileSync(${JSON.stringify(agyPromptsFile)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l).factTag);

process.stdout.write(JSON.stringify({ afterBatch1, callsAfterBatch1, afterBatch2, callsAfterBatch2 }) + '\\n');
`,
    'utf8'
  );

  const { stdout } = await execFileAsync(process.execPath, [driverPath], {
    cwd: sb.botDir,
    env: sb.env({
      HOME: sb.tmpDir,
      USERPROFILE: sb.tmpDir,
      CLAWBOT_MEMORY_MODE: 'off',
      CLAWBOT_CONSOLIDATION_CHUNK_CHARS: '300',
    }),
    timeout: 20_000,
  });

  const result = JSON.parse(stdout.trim().split('\n').pop());

  // Batch 1: processes MAX_CHUNKS (8) of 12, saves chunk_cursor=8 & result='partial', includes earliest CHUNK_FACT_01 AND anomaly-overlapping CHUNK_FACT_11
  assert.equal(result.afterBatch1.total_chunks, 12);
  assert.equal(result.afterBatch1.chunk_cursor, 8);
  assert.equal(result.afterBatch1.chunks_done, 8);
  assert.equal(result.afterBatch1.result, 'partial');
  assert.equal(result.callsAfterBatch1.length, 8);
  assert.ok(result.callsAfterBatch1.includes('CHUNK_FACT_01'), 'Earliest chunk 1 must not be dropped');
  assert.ok(result.callsAfterBatch1.includes('CHUNK_FACT_11'), 'Anomaly-overlapping chunk 11 must be prioritized into batch 1');

  // Batch 2: continues from chunk_cursor=8..12, completes all 12 chunks without duplicates, sets result='ok'
  assert.equal(result.afterBatch2.total_chunks, 12);
  assert.equal(result.afterBatch2.chunk_cursor, 12);
  assert.equal(result.afterBatch2.chunks_done, 12);
  assert.equal(result.afterBatch2.result, 'ok');
  assert.equal(result.callsAfterBatch2.length, 12);
  assert.equal(new Set(result.callsAfterBatch2).size, 12);

  const finalMemory = fs.readFileSync(path.join(sb.botDir, 'MEMORY.md'), 'utf8');
  assert.ok(finalMemory.includes('CHUNK_FACT_01'), 'Earliest morning fact preserved in MEMORY.md');
  assert.ok(finalMemory.includes('CHUNK_FACT_11'), 'Anomaly-overlapping fact preserved in MEMORY.md');
  assert.ok(finalMemory.includes('CHUNK_FACT_12'), 'Latest evening fact preserved in MEMORY.md');
});

test('telemetry-sidecar verify scenario passes end-to-end with latency, VmRSS, and zero-leak assertions', async () => {
  const { summary, reports } = await runVerifyClawbot({
    scenarios: ['telemetry-sidecar'],
    repoRoot: REPO_ROOT,
    quiet: true,
  });
  assert.equal(summary.passed, true, JSON.stringify(reports, null, 2));
  assert.equal(reports.length, 1);
  assert.ok(reports[0].artifacts.median_webhook_to_reply_ms <= 280);
  assert.ok(reports[0].artifacts.vm_rss_mb <= 95);
  assert.equal(reports[0].artifacts.secret_leak_count, 0);
});

test('appendTelemetryEvent and managed proposal rejection block symlink escape on events file, history dir, and botRoot', async (t) => {
  const sb = createSandboxEnv({ botName: 'demo-bot' });
  t.after(() => sb.cleanup());

  const externalVictimFile = path.join(sb.tmpDir, 'outside-host-file.txt');
  fs.writeFileSync(externalVictimFile, 'CLEAN_HOST_FILE\n', 'utf8');
  fs.writeFileSync(path.join(sb.botDir, 'config.json'), JSON.stringify({ role: 'user' }), 'utf8');

  writeProposalFile(sb.botDir, {
    day: '2026-12-24',
    slug: 'demo-prop',
    title: '测试提案',
    target_rel: '.agents/skills/demo/SKILL.md',
    target_layer: 'bot',
    action: 'write',
    patch_content: '# demo\n',
  });

  // 1. Symlinked events_YYYY-MM-DD.jsonl during managed proposal rejection
  const historyDir = path.join(sb.botDir, 'data', 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  const symlinkedEventsFile = path.join(historyDir, 'events_2026-12-25.jsonl');
  fs.symlinkSync(externalVictimFile, symlinkedEventsFile);

  const reply = handleManagedProposalRequest({
    bots: [sb.botDir],
    admin: 'starter-bot',
    targetBot: 'demo-bot',
    cmd: { type: 'reject', index: 1 },
    now: Date.parse('2026-12-25T02:00:00Z'),
    displayNames: { 'demo-bot': '测试助手' },
  });
  assert.match(reply, /已驳回/);
  assert.equal(fs.readFileSync(externalVictimFile, 'utf8'), 'CLEAN_HOST_FILE\n');

  const directFileRes = appendTelemetryEvent(sb.botDir, {
    day: '2026-12-25',
    kind: 'tool_error',
    summary: 'must not follow file symlink',
  });
  assert.equal(directFileRes.written, false);
  assert.equal(directFileRes.reason, 'symlink_blocked');
  assert.equal(fs.readFileSync(externalVictimFile, 'utf8'), 'CLEAN_HOST_FILE\n');

  // 2. Symlinked data/history directory
  fs.rmSync(historyDir, { recursive: true, force: true });
  const externalDir = path.join(sb.tmpDir, 'outside-dir');
  fs.mkdirSync(externalDir, { recursive: true });
  fs.symlinkSync(externalDir, historyDir);

  const directDirRes = appendTelemetryEvent(sb.botDir, {
    day: '2026-12-25',
    kind: 'tool_error',
    summary: 'must not follow directory symlink',
  });
  assert.equal(directDirRes.written, false);
  assert.equal(directDirRes.reason, 'symlink_blocked');
  assert.deepEqual(fs.readdirSync(externalDir), []);

  // 3. Symlinked botRoot itself
  const symlinkBotRoot = path.join(sb.tmpDir, 'symlink-bot-root');
  fs.symlinkSync(externalDir, symlinkBotRoot);
  const rootSymRes = appendTelemetryEvent(symlinkBotRoot, {
    day: '2026-12-25',
    kind: 'tool_error',
    summary: 'must not accept symlink botRoot',
  });
  assert.equal(rootSymRes.written, false);
  assert.equal(rootSymRes.reason, 'symlink_blocked');
});

test('telemetry scrubbing redacts JSON-escaped secrets, Basic Authorization headers, and structured detail secret keys', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(() => sb.cleanup());
  resetTelemetryOffsets();

  const day = '2026-12-24';
  const secretBotToken = 'wx_bot_' + 'secret_tok_98765';
  const secretWebhookKey = 'wh_hook_' + 'secret_key_54321';
  const secretCookie = 'sid=session_cookie_val_112233';
  const secretBasicAuth = 'YWRtaW46U3VwZXJTZWNyZXQ=';
  const secretApiKey = 'custom_' + 'provider_key_778899';
  const secretPassword = 'db_pass' + 'word_val_445566';
  const secretGeneric = 'hmac_' + 'secret_val_990011';

  // Vector A: Nested JSON-escaped quotes inside agy tool output + Basic Authorization
  const convId = 'agy-leak-conv-01';
  const trPath = path.join(
    sb.tmpDir,
    '.gemini',
    'antigravity-cli',
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  fs.mkdirSync(path.dirname(trPath), { recursive: true });
  fs.writeFileSync(
    trPath,
    `${JSON.stringify({
      type: 'GENERIC',
      tool_name: 'run_command',
      exit_code: 1,
      content: {
        stderr: JSON.stringify({
          bot_token: secretBotToken,
          webhook_key: secretWebhookKey,
          Cookie: secretCookie,
          Authorization: `Basic ${secretBasicAuth}`,
          password: secretPassword,
          secret: secretGeneric,
        }),
      },
    })}\n`,
    'utf8'
  );

  await collectPostTurnEvents({
    botRoot: sb.botDir,
    brainId: 'agy',
    requestedBrainId: 'agy',
    conversationId: convId,
    preloadedTopics: [],
    userMessage: `测试网关回调 Basic ${secretBasicAuth}`,
    day,
    env: { HOME: sb.tmpDir },
  });

  // Vector B: Structured detail object with sensitive property keys
  appendTelemetryEvent(sb.botDir, {
    day,
    turn_id: 'turn-structured-detail',
    brain: 'agy',
    kind: 'tool_error',
    summary: 'Structured config error',
    detail: {
      bot_token: secretBotToken,
      webhook_key: secretWebhookKey,
      api_key: secretApiKey,
      password: secretPassword,
      secret: secretGeneric,
      cookie: secretCookie,
      authorization: `Basic ${secretBasicAuth}`,
    },
  });

  const eventsFile = getDailyEventsPath({ botRoot: sb.botDir, day });
  const rawDisk = fs.readFileSync(eventsFile, 'utf8');
  for (const secret of [
    secretBotToken,
    secretWebhookKey,
    secretCookie,
    secretBasicAuth,
    secretApiKey,
    secretPassword,
    secretGeneric,
  ]) {
    assert.equal(rawDisk.includes(secret), false, `Secret "${secret}" must not leak into events JSONL`);
  }

  const parsed = readDailyTelemetryEvents(sb.botDir, day);
  const structuredEv = parsed.find((e) => e.turn_id === 'turn-structured-detail');
  assert.equal(structuredEv?.detail?.bot_token, '[REDACTED]');
  assert.equal(structuredEv?.detail?.webhook_key, '[REDACTED]');
  assert.equal(structuredEv?.detail?.api_key, '[REDACTED]');
  assert.equal(structuredEv?.detail?.password, '[REDACTED]');
  assert.equal(structuredEv?.detail?.secret, '[REDACTED]');
  assert.equal(structuredEv?.detail?.cookie, '[REDACTED]');
  assert.equal(structuredEv?.detail?.authorization, '[REDACTED]');
});

test('scheduler buildPrioritizedChunkOrder prevents morning starvation and runNightlyConsolidation prevents out-of-order causality inversion', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(() => sb.cleanup());

  // Part 1: 8 afternoon event chunks (4..11) must NOT starve morning chunks (0..3) out of Batch 1
  const twelveAfternoonEvents = Array.from({ length: 12 }, (_, i) => ({
    index: i,
    hasEvent: i >= 4,
  }));
  const orderAfternoon = buildPrioritizedChunkOrder(twelveAfternoonEvents, 8);
  assert.deepEqual(orderAfternoon.slice(0, 8), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(orderAfternoon.slice(8), [8, 9, 10, 11]);

  const singleEveningEvent = Array.from({ length: 12 }, (_, i) => ({
    index: i,
    hasEvent: i === 10,
  }));
  const orderSingleEvening = buildPrioritizedChunkOrder(singleEveningEvent, 8);
  assert.deepEqual(orderSingleEvening.slice(0, 8), [0, 1, 2, 3, 4, 5, 6, 10]);
  assert.deepEqual(orderSingleEvening.slice(8), [7, 8, 9, 11]);

  // Part 2: End-to-end causality protection when chunk 10 (20:10 evening final Plan B) runs in Batch 1 before chunk 8 (16:10 afternoon provisional Plan A) in Batch 2
  const targetDay = '2026-11-26';
  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      bot_name: '小助理',
      user_nickname: '主人',
      authorized_user_id: 'user_001',
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'MEMORY.md'),
    '# 核心档案\n\n- 📌 始终用中文回复\n- 发布计划：待定〔11-20〕\n',
    'utf8'
  );

  const historyDir = path.join(sb.botDir, 'data', 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  const logLines = [];
  for (let i = 0; i < 12; i++) {
    const hh = String(i * 2).padStart(2, '0');
    const pad = '用于构造跨段边界测试的稳定填充说明文本'.repeat(10);
    let fact = `常规讨论段落_${String(i).padStart(2, '0')}`;
    if (i === 8) fact = 'PLAN_AFTERNOON_16H_OLD (下午16点暂定方案A)';
    if (i === 10) fact = 'PLAN_EVENING_20H_FINAL (晚上20点推翻方案A，最终拍板方案B)';
    logLines.push(`[${targetDay}T${hh}:10:00.000Z] 微信接收 (user_001): ${fact} ${pad}`);
    logLines.push(`[${targetDay}T${hh}:10:05.000Z] AI回复(实时): 收到 ${fact}`);
  }
  fs.writeFileSync(path.join(historyDir, `chat_${targetDay}.log`), `${logLines.join('\n')}\n`, 'utf8');

  appendTelemetryEvent(sb.botDir, {
    ts: `${targetDay}T20:10:04.000Z`,
    day: targetDay,
    turn_id: 'turn-evening-10',
    brain: 'agy',
    kind: 'topic_miss',
    summary: 'Topic not preloaded: ops.md',
    detail: { topic_file: 'ops.md' },
  });

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const raw = fs.readFileSync(0, 'utf8').trim();
const prompt = JSON.parse(raw)?.message?.content?.[0]?.text || '';
const tail = prompt.split('【昨天的聊天记录').pop() || '';
const planMatch = tail.match(/PLAN_[A-Z0-9_]+/);
const replace = planMatch
  ? [{ id: '#2', text: '- 发布计划：' + planMatch[0] + '〔11-26〕' }]
  : [];
const timeline = planMatch ? ['11-26 决定 ' + planMatch[0]] : [];
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'conv-causality',
    response: JSON.stringify({ replace, insert: [], library: [], timeline, new_topics: [] }),
    usage: { input_tokens: 100, output_tokens: 40 }
  }
}) + '\\n');
`
  );

  const driverPath = path.join(sb.tmpDir, 'driver-causality.mjs');
  fs.writeFileSync(
    driverPath,
    `import { runNightlyConsolidation } from ${JSON.stringify(SCHEDULER_URL)};
await runNightlyConsolidation({ day: ${JSON.stringify(targetDay)} });
await runNightlyConsolidation({ day: ${JSON.stringify(targetDay)} });
`,
    'utf8'
  );

  await execFileAsync(process.execPath, [driverPath], {
    cwd: sb.botDir,
    env: sb.env({
      HOME: sb.tmpDir,
      USERPROFILE: sb.tmpDir,
      CLAWBOT_MEMORY_MODE: 'off',
      CLAWBOT_CONSOLIDATION_CHUNK_CHARS: '300',
    }),
    timeout: 20_000,
  });

  const finalMemory = fs.readFileSync(path.join(sb.botDir, 'MEMORY.md'), 'utf8');
  assert.equal(finalMemory.includes('PLAN_EVENING_20H_FINAL'), true, 'Newer 20:10 evening plan must remain in MEMORY.md');
  assert.equal(finalMemory.includes('PLAN_AFTERNOON_16H_OLD'), false, 'Older 16:10 afternoon plan must not overwrite newer evening plan');

  const finalTimeline = fs.readFileSync(path.join(sb.botDir, 'data', 'memory', 'timeline', '2026-11.md'), 'utf8');
  const idxOld = finalTimeline.indexOf('PLAN_AFTERNOON_16H_OLD');
  const idxFinal = finalTimeline.indexOf('PLAN_EVENING_20H_FINAL');
  assert.ok(idxOld >= 0 && idxFinal >= 0, 'Both timeline milestones must be preserved');
  assert.ok(idxOld < idxFinal, `Expected 16h bullet before 20h bullet in timeline:\n${finalTimeline}`);
});

test('user_correction is detected after cross-process scheduled broadcasts and in-process /brain command replies', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(() => sb.cleanup());

  const ilinkSrv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ret: 0, typing_ticket: 'tk-corr' }));
  });
  await new Promise((r) => ilinkSrv.listen(0, '127.0.0.1', r));
  const ilinkPort = ilinkSrv.address().port;
  const routinePort = await getFreePort();

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      port: routinePort,
      webhook_key: 'wh-corr',
      base_url: `http://127.0.0.1:${ilinkPort}`,
      bot_token: 'wx-corr',
      authorized_user_id: 'user_001',
      user_nickname: '主人',
      bot_name: '小助理',
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'models') {
  process.stdout.write('gemini-2.5-pro\\tGemini 2.5 Pro\\n');
  process.exit(0);
}
fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: { status: 'OK', conversation_id: 'conv-corr-1', response: '好的，已改回深圳天气' }
}) + '\\n');
`
  );

  // Boot routine_server with empty chat history so initial in-memory lastBotReplyAt === 0
  const proc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({
      ROUTINE_MERGE_TEXT_WAIT_MS: '15',
      CLAWBOT_MEMORY_MODE: 'off',
      HOME: sb.tmpDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const deadline = Date.now() + 6000;
    for (;;) {
      try {
        const h = await fetch(`http://127.0.0.1:${routinePort}/health`);
        if (h.status === 200) break;
      } catch {}
      if (Date.now() > deadline) throw new Error('routine_server failed to start');
      await new Promise((r) => setTimeout(r, 15));
    }

    // 1) Simulate separate scheduler.js daemon writing AI回复(定时) to daily chat log while priorBotReplyAt in caller is 0
    const nowMs = Date.now();
    const bjDay = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
    const historyDir = path.join(sb.botDir, 'data', 'history');
    fs.mkdirSync(historyDir, { recursive: true });
    fs.appendFileSync(
      path.join(historyDir, `chat_${bjDay}.log`),
      `[${new Date(nowMs - 10_000).toISOString()}] AI回复(定时): 🌤️ 主人，今天北京晴 15~24°C～\n`,
      'utf8'
    );

    const directWithZeroPrior = detectUserCorrection({
      botRoot: sb.botDir,
      userMessage: '不对，说了多少次不要用北京天气发，我在深圳',
      nowMs,
      priorBotReplyAt: 0,
    });
    assert.equal(directWithZeroPrior.matched, true, 'detectUserCorrection must check disk chat log even when priorBotReplyAt is 0');

    // 2) Send /brain command in live routine_server, then immediately send user correction
    await fetch(`http://127.0.0.1:${routinePort}/webhook/wechat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wh-corr' },
      body: JSON.stringify({
        message_id: 'msg-cmd-1',
        from_user_id: 'user_001',
        message_text: '/brain',
        context_token: 'ctx-1',
      }),
    });
    await new Promise((r) => setTimeout(r, 180));

    await fetch(`http://127.0.0.1:${routinePort}/webhook/wechat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wh-corr' },
      body: JSON.stringify({
        message_id: 'msg-corr-2',
        from_user_id: 'user_001',
        message_text: '不对，说了多少次不要用北京天气发，我在深圳',
        context_token: 'ctx-2',
      }),
    });

    const eventsPath = path.join(historyDir, `events_${bjDay}.jsonl`);
    let foundCorrection = false;
    const waitEnd = Date.now() + 5000;
    while (Date.now() < waitEnd) {
      if (fs.existsSync(eventsPath)) {
        const events = readDailyTelemetryEvents(sb.botDir, bjDay);
        if (events.some((e) => e.kind === 'user_correction')) {
          foundCorrection = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(foundCorrection, true, 'Expected live routine_server to emit user_correction after scheduled/command reply');
  } finally {
    await new Promise((resolve) => {
      proc.once('close', () => resolve());
      proc.kill('SIGTERM');
    });
    await new Promise((r) => ilinkSrv.close(r));
  }
});

test('monitor checkProposals suppresses false merge/patch alerts on auto-applied, diagnostic, and unmerged shared proposals while guarding symlinks', async (t) => {
  const sb = createSandboxEnv({ botName: 'demo-bot' });
  t.after(() => sb.cleanup());

  const botsDir = path.join(sb.tmpDir, 'bots');
  const botDir = path.join(botsDir, 'demo-bot');
  const stateFile = path.join(sb.tmpDir, 'monitor_state.json');
  const alertCfgFile = path.join(sb.tmpDir, 'alert.json');
  fs.mkdirSync(botDir, { recursive: true });

  fs.writeFileSync(
    path.join(botDir, 'config.json'),
    JSON.stringify({
      bot_name: '测试助理',
      user_nickname: '主人',
      is_owner: true,
      bot_token: '',
      authorized_user_id: '',
    }),
    'utf8'
  );
  fs.writeFileSync(alertCfgFile, JSON.stringify({ dedupe_hours: 6 }), 'utf8');

  const runOneMonitorTick = async () => {
    const prevMtime = fs.existsSync(stateFile) ? fs.statSync(stateFile).mtimeMs : 0;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MONITOR_PATH], {
        env: {
          ...process.env,
          CLAWBOT_BOTS_DIR: botsDir,
          CLAWBOT_MONITOR_STATE: stateFile,
          CLAWBOT_ALERT_CONFIG: alertCfgFile,
          MONITOR_INTERVAL_MS: '60000',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let stopping = false;
      const stopChild = () => {
        if (stopping) return;
        stopping = true;
        child.kill('SIGTERM');
      };
      child.stdout.on('data', (d) => {
        out += d.toString('utf8');
      });
      const poll = setInterval(() => {
        try {
          if (fs.existsSync(stateFile) && fs.statSync(stateFile).mtimeMs > prevMtime) {
            clearInterval(poll);
            setTimeout(stopChild, 60);
          }
        } catch {}
      }, 15);
      const hardTimeout = setTimeout(() => {
        clearInterval(poll);
        stopChild();
      }, 3000);
      child.on('error', (err) => {
        clearInterval(poll);
        clearTimeout(hardTimeout);
        reject(err);
      });
      child.on('close', () => {
        clearInterval(poll);
        clearTimeout(hardTimeout);
        resolve(out.split('\n').filter((l) => l.includes('[告警通知]')));
      });
    });
  };

  // Case A: Pending v1 -> rejected -> auto-applied v2 directly in done/ must NOT emit false "已审核通过并上线"
  writeProposalFile(botDir, {
    day: '2026-12-24',
    slug: 'skill-polish',
    kind: 'l2_proposal',
    title: '润色技能说明 v1',
    target_rel: '.agents/skills/demo/SKILL.md',
    target_layer: 'bot',
    action: 'write',
    patch_content: '# Demo v1\n',
  });
  const tick1 = await runOneMonitorTick();
  assert.equal(tick1.length, 1);
  assert.match(tick1[0], /写了一个程序补丁，等管理员测试上线/);

  rejectProposalByIndex(botDir, 1);
  const tick2 = await runOneMonitorTick();
  assert.deepEqual(tick2, []);
  const stateAfterReject = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(stateAfterReject.pendingProposals?.['demo-bot/2026-12-24-skill-polish.md'], undefined);

  writeProposalFile(
    botDir,
    {
      day: '2026-12-24',
      slug: 'skill-polish',
      kind: 'l2_proposal',
      title: '润色技能说明 v2 (自动应用)',
      target_rel: '.agents/skills/demo/SKILL.md',
      target_layer: 'bot',
      action: 'write',
      patch_content: '# Demo v2\n',
      auto_applied: true,
    },
    { subdir: 'done' }
  );
  const tick3 = await runOneMonitorTick();
  assert.deepEqual(tick3, [], 'Auto-applied done/ proposal must not emit false host-merge alert');

  // Case B: l1_probe_diagnostic ignored in pending & done/; shared-layer proposal alerts on pending but NOT false-merged on done/ archive
  writeProposalFile(botDir, {
    day: '2026-12-24',
    slug: 'l1-probe-blocked',
    kind: 'l1_probe_diagnostic',
    title: 'L1 候选变更未通过回归探针已自动拦截',
    target_rel: '.agents/rules/bad.md',
    target_layer: 'shared',
    action: 'write',
    patch_content: '{}',
  });
  writeProposalFile(botDir, {
    day: '2026-12-24',
    slug: 'shared-core-idea',
    kind: 'l2_proposal',
    title: '共享技能建议（尚未在宿主机合入）',
    target_rel: 'skills-store/demo/SKILL.md',
    target_layer: 'shared',
    action: 'write',
    patch_content: '# Shared\n',
  });
  const tick4 = await runOneMonitorTick();
  assert.equal(tick4.length, 1, 'Only shared L2 proposal should alert as pending, not l1_probe_diagnostic');
  assert.match(tick4[0], /写了一个程序补丁/);

  approveProposalByIndex(botDir, 1);
  approveProposalByIndex(botDir, 1);
  const tick5 = await runOneMonitorTick();
  assert.deepEqual(tick5, [], 'Archiving l1_probe_diagnostic and unmerged shared proposal must not emit false merged-and-live alert');

  // Case C (positive control): Explicitly approved bot-local proposal DOES emit merged/live alert
  writeProposalFile(botDir, {
    day: '2026-12-24',
    slug: 'bot-rule-approved',
    kind: 'l2_proposal',
    title: '人工批准的实例规则提案',
    target_rel: '.agents/rules/concise.md',
    target_layer: 'bot',
    action: 'write',
    patch_content: '# 简洁回复\n- 先给结论\n',
  });
  const tick6 = await runOneMonitorTick();
  assert.equal(tick6.length, 1);
  approveProposalByIndex(botDir, 1);
  const tick7 = await runOneMonitorTick();
  assert.equal(tick7.length, 1);
  assert.match(tick7[0], /程序补丁已审核通过并上线/);

  // Case D (symlink guard): Symlinked data/proposals directory is ignored safely
  const symBotDir = path.join(botsDir, 'starter-bot');
  fs.mkdirSync(path.join(symBotDir, 'data'), { recursive: true });
  fs.writeFileSync(
    path.join(symBotDir, 'config.json'),
    JSON.stringify({ bot_name: '沙箱实例', user_nickname: '主人', bot_token: '', authorized_user_id: '' }),
    'utf8'
  );
  const extProposalsDir = path.join(sb.tmpDir, 'external-proposals');
  fs.mkdirSync(extProposalsDir, { recursive: true });
  fs.writeFileSync(path.join(extProposalsDir, '2026-12-24-evil.md'), '# evil\n', 'utf8');
  fs.symlinkSync(extProposalsDir, path.join(symBotDir, 'data', 'proposals'));
  const tick8 = await runOneMonitorTick();
  assert.deepEqual(tick8, [], 'Symlinked data/proposals must be ignored by monitor');
});

test('USER_CORRECTION_RE catches rhetorical catch-out patterns without false positives on normal queries', async () => {
  const { USER_CORRECTION_RE } = await import('../core/telemetry.js');
  for (const hit of [
    '你确定有抓详情页吗？',
    '你怎么又给我发的是.MP4，不是说了要发支持直接播放的卡片吗',
    '你又忘了我之前说的默认城市',
    '隔壁机器人都能直接发新网址，为啥你不行了',
    '别脑补，先查清楚再答',
  ]) {
    assert.equal(USER_CORRECTION_RE.test(hit), true, `Expected match for: ${hit}`);
  }
  for (const normal of [
    '今天厦门天气怎么样？',
    '不对劲啊最近这个接口延迟有点高',
    '帮我确定一下明天下午三点的提醒',
    '为什么天空是蓝色的',
    '今天天气预报不是说好要下雨吗，怎么出太阳了？',
    '这并不是说好坏的问题，帮我客观分析下两个方案的利弊',
    '并不是说过去的方法不行，只是现在想换个新框架试试',
    '美联储不是说好今年要降息两次吗？帮我查下最新点阵图',
    '医生不是说了甘氨酸镁晚上睡前吃吸收更好吗？',
    '巴菲特不是说过别人恐惧我贪婪吗，原话是哪年致股东信里的',
    '帮我审一下这段脚本，把你确定有问题的几行标出来',
    '等你确定有余票了第一时间提醒我',
    '帮我总结这篇论文的数据结论，原文没提到的别脑补',
    '查一下这款椅子的座深调节参数；如果没抓到原表就如实说明，别瞎编',
    '如果面试官问为啥你没留在上一家公司，我该怎么高情商回答？',
    '帮我润色这段短剧台词：\n1. 你怎么又回来了？不是说好再也不见吗',
  ]) {
    assert.equal(USER_CORRECTION_RE.test(normal), false, `Expected non-match for: ${normal}`);
  }
});
