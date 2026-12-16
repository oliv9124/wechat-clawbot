import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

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
        calls.getconfig.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-ticket-live-001' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendtyping') {
        calls.sendtyping.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendmessage') {
        calls.sendmessage.push({ headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-live-${calls.sendmessage.length}` }));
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

test('routine_server rejects unauthorized webhooks, merges burst messages via stdin stream-json agy, replies to iLink, and logs chat history', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const agyCaptureFile = path.join(sb.tmpDir, 'agy-calls.jsonl');
  const expectedReply = '收到合并消息：已同时处理第一句与第二句请求。';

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
    JSON.stringify(
      {
        port: routinePort,
        webhook_key: 'webhook-secret-001',
        base_url: mockIlink.baseUrl,
        bot_token: 'wx-bot-tok-1',
        authorized_user_id: 'user_001',
        user_nickname: '主人',
        bot_name: 'starter-bot',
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
  if (a.includes('第一句测试输入') || a.includes('第二句补充说明')) {
    process.stderr.write('Prompt leaked into argv: ' + a);
    process.exit(3);
  }
}
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = JSON.parse(rawStdin);
const promptText = inputEvent?.message?.content?.[0]?.text || '';
if (!promptText) {
  process.stderr.write('Missing prompt text on stdin stream-json');
  process.exit(4);
}
fs.appendFileSync(${JSON.stringify(agyCaptureFile)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: { usage: { input_tokens: 180, cache_read_tokens: 20, output_tokens: 32 } }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'conv-live-test-001',
    response: ${JSON.stringify(expectedReply)},
    usage: { input_tokens: 200, output_tokens: 32 }
  }
}) + '\\n');
`
  );

  serverProc = spawn(process.execPath, [ROUTINE_SERVER_PATH], {
    cwd: sb.botDir,
    env: sb.env({
      ROUTINE_MERGE_TEXT_WAIT_MS: '160',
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
    { label: 'GET /health 200' }
  );

  const unauthRes = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wrong-key',
    },
    body: JSON.stringify({
      message_id: 'msg-unauth',
      from_user_id: 'user_001',
      message_text: '不应通过鉴权',
      context_token: 'ctx-unauth',
    }),
  });
  assert.equal(unauthRes.status, 401);

  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer webhook-secret-001',
  };

  const res1 = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      message_id: 'msg-burst-1',
      from_user_id: 'user_001',
      message_text: '第一句测试输入',
      context_token: 'ctx-burst-1',
    }),
  });
  assert.equal(res1.status, 200);

  await new Promise((r) => setTimeout(r, 5));

  const res2 = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      message_id: 'msg-burst-2',
      from_user_id: 'user_001',
      message_text: '第二句补充说明',
      context_token: 'ctx-burst-2',
    }),
  });
  assert.equal(res2.status, 200);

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
    { label: `inbox drain and iLink reply (logs:\n${serverLogs})` }
  );

  assert.equal(
    fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json')).length,
    0
  );

  assert.ok(mockIlink.calls.getconfig.length >= 1);
  assert.equal(mockIlink.calls.getconfig[0].body.ilink_user_id, 'user_001');
  assert.ok(mockIlink.calls.sendtyping.some((c) => c.body.status === 1 && c.body.typing_ticket === 'typing-ticket-live-001'));
  assert.ok(mockIlink.calls.sendtyping.some((c) => c.body.status === 2 && c.body.typing_ticket === 'typing-ticket-live-001'));

  assert.equal(mockIlink.calls.sendmessage.length, 1);
  const sentMsg = mockIlink.calls.sendmessage[0].body.msg;
  assert.equal(sentMsg.to_user_id, 'user_001');
  assert.equal(sentMsg.context_token, 'ctx-burst-2');
  assert.equal(sentMsg.item_list[0].text_item.text, expectedReply);

  const agyLines = fs.readFileSync(agyCaptureFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(agyLines.length, 1);
  assert.ok(agyLines[0].args.includes('--input-format'));
  assert.ok(agyLines[0].args.includes('stream-json'));
  assert.match(agyLines[0].promptText, /1\. 第一句测试输入/);
  assert.match(agyLines[0].promptText, /2\. 第二句补充说明/);

  const historyDir = path.join(sb.botDir, 'data', 'history');
  const historyFiles = fs.readdirSync(historyDir).filter((f) => /^chat_\d{4}-\d{2}-\d{2}\.log$/.test(f));
  assert.equal(historyFiles.length, 1);
  const historyContent = fs.readFileSync(path.join(historyDir, historyFiles[0]), 'utf8');
  assert.match(historyContent, /微信接收 \(user_001\):/);
  assert.match(historyContent, /1\. 第一句测试输入/);
  assert.match(historyContent, /2\. 第二句补充说明/);
  assert.match(historyContent, new RegExp(`AI回复\\(实时\\): ${expectedReply}`));

  const closePromise = new Promise((resolve) => serverProc.once('close', (code, signal) => resolve({ code, signal })));
  serverProc.kill('SIGTERM');
  const closed = await closePromise;
  assert.ok(closed.signal === 'SIGTERM' || closed.code !== undefined);
});
