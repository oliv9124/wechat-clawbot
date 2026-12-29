import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export const name = 'webhook-merge';
export const title = 'Routine webhook auth, rapid burst merge, iLink delivery, and VmRSS budget';

const RSS_BUDGET_MB = 105;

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

      if (req.method === 'POST' && req.url === '/ilink/bot/getconfig') {
        calls.getconfig.push({ body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-verify-01' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendtyping') {
        calls.sendtyping.push({ body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendmessage') {
        calls.sendmessage.push({ body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-verify-${calls.sendmessage.length}` }));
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

async function waitForCondition(predicate, { timeoutMs = 6000, intervalMs = 15, label = 'condition' } = {}) {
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
  const agyCaptureFile = path.join(sb.tmpDir, 'agy-calls.jsonl');
  const expectedReply = '合并回复：已同时接收并处理第一条快发消息与第二条补充说明。';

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

    sb.createFakeBinary(
      'agy',
      `import fs from 'node:fs';
const args = process.argv.slice(2);
for (const a of args) {
  if (a.includes('第一条快发消息') || a.includes('第二条补充说明')) {
    process.stderr.write('Prompt leaked into argv');
    process.exit(3);
  }
}
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = JSON.parse(rawStdin);
const promptText = inputEvent?.message?.content?.[0]?.text || '';
fs.appendFileSync(${JSON.stringify(agyCaptureFile)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: { usage: { input_tokens: 140, cache_read_tokens: 16, output_tokens: 28 } }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'conv-verify-merge-01',
    response: ${JSON.stringify(expectedReply)},
    usage: { input_tokens: 156, output_tokens: 28 }
  }
}) + '\\n');
`
    );

    const bootT0 = performance.now();
    serverProc = spawn(process.execPath, [routineServerPath], {
      cwd: sb.botDir,
      env: sb.env({
        ROUTINE_MERGE_TEXT_WAIT_MS: '60',
        CLAWBOT_MEMORY_MODE: 'off',
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
    serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

    const baseRoutineUrl = `http://127.0.0.1:${routinePort}`;
    let healthStatus = 0;

    await waitForCondition(
      async () => {
        try {
          const res = await fetch(`${baseRoutineUrl}/health`);
          healthStatus = res.status;
          return res.status === 200;
        } catch {
          return false;
        }
      },
      { label: 'routine_server GET /health 200' }
    );
    const startupMs = Math.round((performance.now() - bootT0) * 100) / 100;

    const unauthRes = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer bad-key',
      },
      body: JSON.stringify({
        message_id: 'msg-unauth-01',
        from_user_id: 'user_001',
        message_text: '未授权请求不应入队',
        context_token: 'ctx-unauth',
      }),
    });

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wh-key-01',
    };

    const burstT0 = performance.now();
    const res1 = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        message_id: 'msg-burst-1',
        from_user_id: 'user_001',
        message_text: '第一条快发消息',
        context_token: 'ctx-burst-1',
      }),
    });
    await new Promise((r) => setTimeout(r, 5));
    const res2 = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        message_id: 'msg-burst-2',
        from_user_id: 'user_001',
        message_text: '第二条补充说明',
        context_token: 'ctx-burst-2',
      }),
    });

    const pendingDir = path.join(sb.botDir, 'data', 'inbox', 'pending');
    const processingDir = path.join(sb.botDir, 'data', 'inbox', 'processing');

    await waitForCondition(
      () => {
        const pendingCount = fs.existsSync(pendingDir)
          ? fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json')).length
          : 0;
        const processingCount = fs.existsSync(processingDir)
          ? fs.readdirSync(processingDir).filter((f) => f.endsWith('.json')).length
          : 0;
        return (
          pendingCount === 0 &&
          processingCount === 0 &&
          mockIlink.calls.sendmessage.length === 1 &&
          mockIlink.calls.sendtyping.some((c) => c.body.status === 2)
        );
      },
      { label: `inbox drain and iLink reply (${serverLogs.slice(-400)})` }
    );
    const roundtripMs = Math.round((performance.now() - burstT0) * 100) / 100;

    const vmRssMb = readProcVmRssMb(serverProc.pid);

    const agyCalls = fs.existsSync(agyCaptureFile)
      ? fs.readFileSync(agyCaptureFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];

    const mergedPrompt = agyCalls[0]?.promptText || '';
    const promptMergedBoth =
      agyCalls.length === 1 &&
      /1\. 第一条快发消息/.test(mergedPrompt) &&
      /2\. 第二条补充说明/.test(mergedPrompt);

    const sentMsg = mockIlink.calls.sendmessage[0]?.body?.msg || null;
    const replyText = sentMsg?.item_list?.[0]?.text_item?.text || '';
    const typingStatuses = mockIlink.calls.sendtyping.map((c) => c.body.status);

    const historyDir = path.join(sb.botDir, 'data', 'history');
    const historyFiles = fs.existsSync(historyDir)
      ? fs.readdirSync(historyDir).filter((f) => /^chat_\d{4}-\d{2}-\d{2}\.log$/.test(f))
      : [];
    const historyContent = historyFiles.length
      ? fs.readFileSync(path.join(historyDir, historyFiles[0]), 'utf8')
      : '';
    const historyLogged =
      /1\. 第一条快发消息/.test(historyContent) &&
      /2\. 第二条补充说明/.test(historyContent) &&
      historyContent.includes(expectedReply);

    const assertions = [
      {
        name: 'health_endpoint_200',
        ok: healthStatus === 200,
        actual: healthStatus,
        expected: 200,
      },
      {
        name: 'unauthorized_webhook_rejected_401',
        ok: unauthRes.status === 401,
        actual: unauthRes.status,
        expected: 401,
      },
      {
        name: 'burst_webhooks_accepted_200',
        ok: res1.status === 200 && res2.status === 200,
        actual: [res1.status, res2.status],
        expected: [200, 200],
      },
      {
        name: 'burst_merged_into_single_agy_stdin_turn',
        ok: promptMergedBoth,
        actual: { agy_calls: agyCalls.length, matched_both: promptMergedBoth },
        expected: { agy_calls: 1, matched_both: true },
      },
      {
        name: 'ilink_reply_delivered_with_latest_context_token',
        ok:
          mockIlink.calls.sendmessage.length === 1 &&
          sentMsg?.to_user_id === 'user_001' &&
          sentMsg?.context_token === 'ctx-burst-2' &&
          replyText === expectedReply,
        actual: {
          count: mockIlink.calls.sendmessage.length,
          to_user_id: sentMsg?.to_user_id || null,
          context_token: sentMsg?.context_token || null,
          reply_text: replyText,
        },
        expected: {
          count: 1,
          to_user_id: 'user_001',
          context_token: 'ctx-burst-2',
          reply_text: expectedReply,
        },
      },
      {
        name: 'ilink_typing_start_and_stop_sent',
        ok: typingStatuses.includes(1) && typingStatuses.includes(2),
        actual: typingStatuses,
        expected: [1, 2],
      },
      {
        name: 'daily_chat_history_logged',
        ok: historyLogged,
        actual: historyLogged,
        expected: true,
      },
      {
        name: 'routine_server_vm_rss_within_105_mib',
        ok: Number.isFinite(vmRssMb) && vmRssMb > 0 && vmRssMb <= RSS_BUDGET_MB,
        actual: vmRssMb,
        expected: `<= ${RSS_BUDGET_MB}`,
      },
    ];

    return {
      assertions,
      artifacts: {
        startup_ms: startupMs,
        roundtrip_ms: roundtripMs,
        vm_rss_mb: vmRssMb,
        rss_budget_mb: RSS_BUDGET_MB,
        agy_call_count: agyCalls.length,
        ilink_sendmessage_count: mockIlink.calls.sendmessage.length,
        ilink_messages: mockIlink.calls.sendmessage.map((c) => c.body),
        typing_statuses: typingStatuses,
      },
    };
  } finally {
    await stopChild(serverProc);
    await mockIlink.close();
    await sb.cleanup();
  }
}
