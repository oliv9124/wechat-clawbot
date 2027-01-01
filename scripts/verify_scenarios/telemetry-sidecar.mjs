import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const name = 'telemetry-sidecar';
export const title = 'Post-turn anomaly telemetry sidecar, secret boundary scrubbing, dialogue cues, and latency/VmRSS budgets';

const RSS_BUDGET_MB = 95;
const MEDIAN_REPLY_BUDGET_MS = 280;
const SIDECAR_SCAN_BUDGET_MS = 25;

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
    sendmessage: [],
  };

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const receivedAt = performance.now();

      if (req.method === 'POST' && req.url === '/ilink/bot/getconfig') {
        calls.getconfig.push({ body, receivedAt });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-telemetry-01' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendtyping') {
        calls.sendtyping.push({ body, receivedAt });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendmessage') {
        calls.sendmessage.push({ body, receivedAt });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-tel-${calls.sendmessage.length}` }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        calls,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function waitForCondition(predicate, { timeoutMs = 8000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function readProcVmRssMb(pid) {
  try {
    const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = statusText.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    if (!match) return null;
    return Math.round((Number(match[1]) / 1024) * 100) / 100;
  } catch {
    return null;
  }
}

function computeMedian(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(val * 100) / 100;
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
    }, 2000);
    proc.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    try { proc.kill('SIGTERM'); } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export async function run({ repoRoot, createSandboxEnv }) {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const routineServerPath = path.join(repoRoot, 'core', 'routine_server.js');
  const convId = 'conv-telemetry-verify-01';
  const transcriptPath = path.join(
    sb.tmpDir,
    '.gemini',
    'antigravity-cli',
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const turnCounterFile = path.join(sb.tmpDir, 'agy-turn-count.txt');
  const snapshotDriverPath = path.join(sb.tmpDir, 'prep-undo-snapshot.mjs');

  const simulatedSecrets = [
    'secret-tok-123',
    'wx-live-secret-999',
    'wh-secret-888',
    'cookieSecretAbc12345',
    ('sk-proj-' + 'LiveSecretKey1234567890'),
    ('AIzaSy' + 'DummyGoogleKey1234567890abc'),
    ('ghp_' + 'DummyGithubPatToken1234567890'),
    ('13812' + '345678'),
    'dGhpcyBpcyBhIHZlcnkgbG9uZyBiYXNlNjQgdG9rZW4gMTIzNDU2',
  ];

  let serverProc = null;
  let serverLogs = '';

  try {
    fs.writeFileSync(
      path.join(sb.botDir, 'config.json'),
      JSON.stringify(
        {
          port: routinePort,
          webhook_key: 'wh-key-01',
          base_url: mockIlink.baseUrl,
          bot_token: 'wx-tok-01',
          authorized_user_id: 'user_001',
          user_nickname: '用户',
          bot_name: '小助理',
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      path.join(sb.botDir, 'MEMORY.md'),
      '# 核心档案\n\n- 📌 始终保持简洁准确的中文回复\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(sb.botDir, 'topics.json'),
      JSON.stringify(
        {
          topics: [
            {
              name: '运维',
              file: 'ops.md',
              keywords: ['部署', '监控'],
            },
            {
              name: '周报规范',
              file: 'weekly.md',
              keywords: ['周报'],
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    fs.mkdirSync(path.join(sb.botDir, 'data', 'memory', 'topics'), { recursive: true });
    fs.writeFileSync(
      path.join(sb.botDir, 'data', 'memory', 'topics', 'ops.md'),
      '# 运维专题\n\n- 容器异常退出时先核查退出码与日志轮转配额\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(sb.botDir, 'data', 'memory', 'topics', 'weekly.md'),
      '# 周报规范\n\n- 周报统一按三段式要点输出\n',
      'utf8'
    );

    // Prepare a standalone memory_history snapshot + edited rule so live `撤销 1` succeeds via webhook
    const historyModuleUrl = pathToFileURL(path.join(repoRoot, 'core', 'memory_history.js')).href;
    fs.writeFileSync(
      snapshotDriverPath,
      `import fs from 'node:fs';
import path from 'node:path';
import { useStandaloneHistory, snapshotAll, buildDigest, markDigestDelivered } from ${JSON.stringify(historyModuleUrl)};
const botDir = ${JSON.stringify(sb.botDir)};
const botsDir = path.dirname(botDir);
useStandaloneHistory(botDir);
snapshotAll({ botsDir, force: true });
const rulePath = path.join(botDir, '.agents', 'rules', 'temp-rule.md');
fs.mkdirSync(path.dirname(rulePath), { recursive: true });
fs.writeFileSync(rulePath, '---\\ntrigger: always_on\\n---\\n\\n# 临时草稿规则\\n\\n- 这是一条待撤销的测试规则。\\n', 'utf8');
snapshotAll({ botsDir, force: true });
const digest = buildDigest({ botsDir, bot: path.basename(botDir) });
if (digest) markDigestDelivered(digest);
`,
      'utf8'
    );
    await execFileAsync(process.execPath, [snapshotDriverPath], {
      cwd: sb.botDir,
      env: sb.env({ HOME: sb.tmpDir, USERPROFILE: sb.tmpDir }),
      timeout: 15_000,
    });

    // Programmable fake agy binary writing a 200-line mock transcript on turn 1 and appending clean lines on turns 2..5
    sb.createFakeBinary(
      'agy',
      `import fs from 'node:fs';
import path from 'node:path';
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = rawStdin ? JSON.parse(rawStdin) : {};
const promptText = inputEvent?.message?.content?.[0]?.text || '';
const countPath = ${JSON.stringify(turnCounterFile)};
const prev = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) : 0;
const turnNum = prev + 1;
fs.writeFileSync(countPath, String(turnNum), 'utf8');

const trPath = ${JSON.stringify(transcriptPath)};
fs.mkdirSync(path.dirname(trPath), { recursive: true });

if (turnNum === 1) {
  const lines = [];
  for (let i = 0; i < 198; i++) {
    lines.push(JSON.stringify({
      type: 'STEP',
      step_index: i,
      tool_calls: [{ name: 'list_dir', args: { Path: 'data/downloads' } }],
      exit_code: 0
    }));
  }
  lines.push(JSON.stringify({
    type: 'TOOL_CALL',
    tool_calls: [
      {
        name: 'read_file',
        args: { Path: 'data/memory/topics/ops.md' }
      }
    ]
  }));
  lines.push(JSON.stringify({
    type: 'GENERIC',
    tool_name: 'run_command',
    exit_code: 1,
    content: 'HTTP 401 Authorization: Bearer secret-tok-123 bot_token="' + 'wx-live-' + 'secret-999" webhook_key=wh-secret-888 Cookie: ' + 'SESS' + 'DATA=cookieSecretAbc12345; sid=1 key1=' + 'sk-proj-' + 'LiveSecretKey1234567890 key2=' + 'AIzaSy' + 'DummyGoogleKey1234567890abc key3=' + 'ghp_' + 'DummyGithubPatToken1234567890 tel=' + '13812' + '345678 blob=dGhpcyBpcyBhIHZlcnkgbG9uZyBiYXNlNjQgdG9rZW4gMTIzNDU2'
  }));
  fs.writeFileSync(trPath, lines.join('\\n') + '\\n', 'utf8');
} else {
  fs.appendFileSync(trPath, JSON.stringify({
    type: 'GENERIC',
    tool_name: 'run_command',
    exit_code: 0,
    content: 'ok turn ' + turnNum
  }) + '\\n', 'utf8');
}

const replyText = turnNum === 1
  ? '已排查容器退出原因，详见参考说明。'
  : '收到，直接给结论：容器因健康检查探针超时触发重启（第 ' + turnNum + ' 轮）。';

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: ${JSON.stringify(convId)},
    response: replyText,
    usage: { input_tokens: 120, output_tokens: 24 }
  }
}) + '\\n');
`
    );

    serverProc = spawn(process.execPath, [routineServerPath], {
      cwd: sb.botDir,
      env: sb.env({
        ROUTINE_MERGE_TEXT_WAIT_MS: '20',
        CLAWBOT_MEMORY_MODE: 'standalone',
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
    serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

    const baseRoutineUrl = `http://127.0.0.1:${routinePort}`;
    await waitForCondition(
      async () => {
        try {
          const res = await fetch(`${baseRoutineUrl}/health`);
          return res.status === 200;
        } catch {
          return false;
        }
      },
      { label: 'routine_server GET /health 200' }
    );

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wh-key-01',
    };

    const turnMessages = [
      '帮我看看昨晚容器为什么异常重启了',
      '不对，别发链接直接给结论',
      '请补充一下重启后的健康检查状态',
      '再确认一下日志轮转保留天数',
      '好的，整理成一句话摘要',
    ];

    const roundtripSamplesMs = [];
    for (let idx = 0; idx < turnMessages.length; idx++) {
      const prevMsgCount = mockIlink.calls.sendmessage.length;
      const prevStopTypingCount = mockIlink.calls.sendtyping.filter((c) => c.body.status === 2).length;
      const t0 = performance.now();

      const res = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          message_id: `msg-tel-turn-${idx + 1}`,
          from_user_id: 'user_001',
          message_text: turnMessages[idx],
          context_token: `ctx-tel-${idx + 1}`,
        }),
      });
      if (res.status !== 200) {
        throw new Error(`Webhook turn ${idx + 1} returned HTTP ${res.status}`);
      }

      await waitForCondition(
        () =>
          mockIlink.calls.sendmessage.length > prevMsgCount &&
          mockIlink.calls.sendtyping.filter((c) => c.body.status === 2).length > prevStopTypingCount,
        { label: `turn ${idx + 1} iLink delivery (${serverLogs.slice(-300)})` }
      );

      const sentEntry = mockIlink.calls.sendmessage[prevMsgCount];
      const latencyMs = Math.round((sentEntry.receivedAt - t0) * 100) / 100;
      roundtripSamplesMs.push(latencyMs);
    }

    // Trigger live `撤销 1` system command to verify undo_feedback sidecar capture
    const prevUndoMsgCount = mockIlink.calls.sendmessage.length;
    const undoRes = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        message_id: 'msg-tel-undo-1',
        from_user_id: 'user_001',
        message_text: '撤销 1',
        context_token: 'ctx-tel-undo-1',
      }),
    });
    if (undoRes.status !== 200) {
      throw new Error(`Undo webhook returned HTTP ${undoRes.status}`);
    }

    const historyDir = path.join(sb.botDir, 'data', 'history');
    await waitForCondition(
      () => {
        if (mockIlink.calls.sendmessage.length <= prevUndoMsgCount) return false;
        if (!fs.existsSync(historyDir)) return false;
        const evFiles = fs.readdirSync(historyDir).filter((f) => /^events_\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
        if (!evFiles.length) return false;
        const raw = fs.readFileSync(path.join(historyDir, evFiles[0]), 'utf8');
        const kinds = raw
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try { return JSON.parse(l).kind; } catch { return ''; }
          });
        return (
          kinds.includes('tool_error') &&
          kinds.includes('topic_miss') &&
          kinds.includes('user_correction') &&
          kinds.includes('undo_feedback')
        );
      },
      { label: `events_YYYY-MM-DD.jsonl sidecar flush (${serverLogs.slice(-400)})` }
    );

    const vmRssMb = readProcVmRssMb(serverProc.pid);
    const medianReplyMs = computeMedian(roundtripSamplesMs);

    // Measure direct incremental scan duration on a 200-line transcript to verify <= 25ms scan budget
    const telemetryMod = await import(pathToFileURL(path.join(repoRoot, 'core', 'telemetry.js')).href);
    telemetryMod.resetTelemetryOffsets();
    const scanBenchBotDir = path.join(sb.tmpDir, 'scan-bench-bot');
    fs.mkdirSync(scanBenchBotDir, { recursive: true });
    const scanRes = await telemetryMod.collectPostTurnEvents({
      botRoot: scanBenchBotDir,
      brainId: 'agy',
      conversationId: convId,
      preloadedTopics: ['weekly.md'],
      userMessage: '帮我看看昨晚容器为什么异常重启了',
      env: { HOME: sb.tmpDir },
    });

    const eventFiles = fs.readdirSync(historyDir).filter((f) => /^events_\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
    const rawEventsContent = eventFiles
      .map((f) => fs.readFileSync(path.join(historyDir, f), 'utf8'))
      .join('');
    const eventLines = rawEventsContent.split('\n').filter((l) => l.trim().length > 0);
    const events = eventLines.map((l) => JSON.parse(l));

    const leakedSecrets = simulatedSecrets.filter((s) => rawEventsContent.includes(s));
    const maxLineBytes = eventLines.reduce(
      (max, line) => Math.max(max, Buffer.byteLength(`${line}\n`, 'utf8')),
      0
    );

    const toolErrors = events.filter((e) => e.kind === 'tool_error');
    const topicMisses = events.filter((e) => e.kind === 'topic_miss');
    const userCorrections = events.filter((e) => e.kind === 'user_correction');
    const undoFeedbacks = events.filter((e) => e.kind === 'undo_feedback');
    const transcriptLineCount = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n').length;

    const assertions = [
      {
        name: 'all_ilink_replies_delivered_including_undo',
        ok: mockIlink.calls.sendmessage.length === 6,
        actual: mockIlink.calls.sendmessage.length,
        expected: 6,
      },
      {
        name: 'mock_transcript_has_at_least_200_lines',
        ok: transcriptLineCount >= 200,
        actual: transcriptLineCount,
        expected: '>= 200',
      },
      {
        name: 'tool_error_topic_miss_user_correction_and_undo_recorded_without_duplicates',
        ok:
          toolErrors.length === 1 &&
          toolErrors[0]?.detail?.exit_code === 1 &&
          topicMisses.length === 1 &&
          topicMisses[0]?.detail?.topic_file === 'ops.md' &&
          String(topicMisses[0]?.detail?.user_message || '').includes('容器为什么异常重启') &&
          userCorrections.length === 1 &&
          String(userCorrections[0]?.detail?.user_message || '').includes('别发链接直接给结论') &&
          undoFeedbacks.length === 1,
        actual: {
          tool_error_count: toolErrors.length,
          topic_miss_count: topicMisses.length,
          topic_miss_file: topicMisses[0]?.detail?.topic_file || null,
          user_correction_count: userCorrections.length,
          undo_feedback_count: undoFeedbacks.length,
        },
        expected: {
          tool_error_count: 1,
          topic_miss_count: 1,
          topic_miss_file: 'ops.md',
          user_correction_count: 1,
          undo_feedback_count: 1,
        },
      },
      {
        name: 'zero_secret_leaks_in_events_jsonl',
        ok: leakedSecrets.length === 0,
        actual: leakedSecrets,
        expected: [],
      },
      {
        name: 'ndjson_lines_within_2048_utf8_bytes_and_valid_schema',
        ok:
          events.length === 4 &&
          maxLineBytes <= 2048 &&
          events.every(
            (e) =>
              typeof e.ts === 'string' &&
              /^\d{4}-\d{2}-\d{2}$/.test(e.day) &&
              typeof e.turn_id === 'string' &&
              typeof e.brain === 'string' &&
              typeof e.summary === 'string' &&
              e.summary.length <= 300
          ),
        actual: { count: events.length, max_line_bytes: maxLineBytes },
        expected: { count: 4, max_line_bytes_lte: 2048 },
      },
      {
        name: 'webhook_to_reply_median_within_280ms_with_200_line_transcript',
        ok: medianReplyMs > 0 && medianReplyMs <= MEDIAN_REPLY_BUDGET_MS,
        actual: { median_ms: medianReplyMs, samples_ms: roundtripSamplesMs },
        expected: `<= ${MEDIAN_REPLY_BUDGET_MS}`,
      },
      {
        name: 'sidecar_200_line_incremental_scan_within_25ms',
        ok: scanRes.scanDurationMs <= SIDECAR_SCAN_BUDGET_MS,
        actual: scanRes.scanDurationMs,
        expected: `<= ${SIDECAR_SCAN_BUDGET_MS}`,
      },
      {
        name: 'routine_server_vm_rss_within_95_mib',
        ok: Number.isFinite(vmRssMb) && vmRssMb > 0 && vmRssMb <= RSS_BUDGET_MB,
        actual: vmRssMb,
        expected: `<= ${RSS_BUDGET_MB}`,
      },
    ];

    return {
      assertions,
      artifacts: {
        median_webhook_to_reply_ms: medianReplyMs,
        webhook_to_reply_samples_ms: roundtripSamplesMs,
        reply_budget_ms: MEDIAN_REPLY_BUDGET_MS,
        sidecar_scan_200_lines_ms: scanRes.scanDurationMs,
        sidecar_scan_budget_ms: SIDECAR_SCAN_BUDGET_MS,
        vm_rss_mb: vmRssMb,
        rss_budget_mb: RSS_BUDGET_MB,
        transcript_lines: transcriptLineCount,
        secret_leak_count: leakedSecrets.length,
        remote_llm_tokens: 0,
        events_recorded: events,
      },
    };
  } finally {
    await stopChild(serverProc);
    await mockIlink.close();
    await sb.cleanup();
  }
}
