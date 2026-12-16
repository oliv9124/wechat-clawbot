process.env.CLAWBOT_TOKEN_RETRY_GAP_MS = '10';
process.env.CLAWBOT_TEXT_PART_GAP_MS = '10';

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

const {
  TOKEN_TTL_MS,
  RECENT_TOKENS_MAX,
  TOKEN_MAX_TRIES,
  TEXT_MAX_BYTES,
  mergeRecentTokens,
  sendWithTokenFallback,
  sendWechatReply,
  splitTextForWechat,
  saveRuntimeState,
} = await import('../core/wechat_reply.js');

const tokenHashPrefix = (tok) => crypto.createHash('sha256').update(String(tok)).digest('hex').slice(0, 16);

function startMockIlinkServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const reply = await handler(req.url, body, req.headers);
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.json));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('mergeRecentTokens deduplicates tokens, drops expired entries, and caps at RECENT_TOKENS_MAX', () => {
  const now = 1_750_000_000_000;
  const expiredAt = now - TOKEN_TTL_MS - 1000;
  const existing = [
    { token: 'tok-expired', at: expiredAt },
    { token: 'tok-a', at: now - 5000 },
    { token: 'tok-b', at: now - 3000 },
  ];
  const added = [
    { token: 'tok-a', at: now - 1000 },
    ...Array.from({ length: 35 }, (_, i) => ({ token: `tok-bulk-${i}`, at: now - 40_000 + i * 100 })),
  ];

  const merged = mergeRecentTokens(existing, added, now);
  assert.equal(merged.length, RECENT_TOKENS_MAX);
  assert.equal(merged.some((x) => x.token === 'tok-expired'), false);
  assert.equal(merged[merged.length - 1].token, 'tok-a');
  assert.equal(merged[merged.length - 1].at, now - 1000);
  for (let i = 1; i < merged.length; i++) {
    assert.ok(merged[i - 1].at <= merged[i].at);
  }
});

test('sendWithTokenFallback rotates past prepare-failed tokens to fresh token in forwarder.json and records used-up hashes', async (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());
  process.chdir(sb.botDir);

  const now = Date.now();
  saveRuntimeState('forwarder', {
    recent_context_tokens: [
      { token: 'tok-fresh-old', at: now - 30_000 },
      { token: 'tok-fresh-win', at: now - 20_000 },
      { token: 'tok-used-last', at: now - 10_000 },
    ],
  });

  const attemptedTokens = [];
  const exhaustedSet = new Set(['tok-preferred-dead', 'tok-used-last']);
  const mock = await startMockIlinkServer((url, body) => {
    assert.equal(url, '/ilink/bot/sendmessage');
    const tok = body.msg?.context_token;
    attemptedTokens.push(tok);
    if (exhaustedSet.has(tok)) {
      return { json: { ret: -2, errmsg: 'prepare failed' } };
    }
    return { json: { ret: 0, errmsg: 'ok', message_id: 'wx-ok-1' } };
  });
  t.after(() => mock.close());

  const config = { base_url: mock.baseUrl, bot_token: 'bot-token-test' };
  const result = await sendWechatReply('user_001', 'tok-preferred-dead', '测试凭证轮换回复', config);
  assert.equal(result.message_id, 'wx-ok-1');
  assert.deepEqual(attemptedTokens, ['tok-preferred-dead', 'tok-used-last', 'tok-fresh-win']);

  const stateDir = path.join(sb.botDir, 'data', 'state');
  const usedUpFiles = fs.readdirSync(stateDir).filter((f) => /^used_up_tokens\..+\.json$/.test(f));
  assert.equal(usedUpFiles.length, 1);
  const rawUsedUp = fs.readFileSync(path.join(stateDir, usedUpFiles[0]), 'utf8');
  assert.equal(rawUsedUp.includes('tok-preferred-dead'), false);
  assert.equal(rawUsedUp.includes('tok-used-last'), false);
  const usedUpObj = JSON.parse(rawUsedUp);
  assert.ok(usedUpObj[tokenHashPrefix('tok-preferred-dead')]);
  assert.ok(usedUpObj[tokenHashPrefix('tok-used-last')]);
  assert.equal(usedUpObj[tokenHashPrefix('tok-fresh-win')], undefined);

  attemptedTokens.length = 0;
  await sendWechatReply('user_001', 'tok-preferred-dead', '第二次直接跳过已耗尽凭证', config);
  assert.deepEqual(attemptedTokens, ['tok-fresh-win']);
});

test('sendWithTokenFallback caps prepare-failed attempts at TOKEN_MAX_TRIES = 3 and rethrows non-prepare errors immediately', async (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());
  process.chdir(sb.botDir);

  assert.equal(TOKEN_MAX_TRIES, 3);
  const now = Date.now();
  saveRuntimeState('forwarder', {
    recent_context_tokens: [
      { token: 'tok-1', at: now - 5000 },
      { token: 'tok-2', at: now - 4000 },
      { token: 'tok-3', at: now - 3000 },
      { token: 'tok-4', at: now - 2000 },
      { token: 'tok-5', at: now - 1000 },
    ],
  });

  const tried = [];
  const mock = await startMockIlinkServer((url, body) => {
    const tok = body.msg?.context_token;
    tried.push(tok);
    if (tok === 'tok-auth-fail') {
      return { status: 401, json: { ret: -1, errmsg: 'invalid token' } };
    }
    return { json: { ret: -2, errmsg: 'prepare failed' } };
  });
  t.after(() => mock.close());

  const config = { base_url: mock.baseUrl, bot_token: 'bot-token-test' };

  await assert.rejects(
    () => sendWechatReply('user_001', 'tok-0', '全部被拒', config),
    (err) => {
      assert.equal(err.allTokensUsedUp, true);
      assert.equal(err.tried, 3);
      return true;
    }
  );
  assert.equal(tried.length, 3);
  assert.deepEqual(tried, ['tok-0', 'tok-5', 'tok-4']);

  tried.length = 0;
  await assert.rejects(
    () => sendWithTokenFallback('tok-auth-fail', (ctx) => sendWechatReply('user_001', ctx, '认证错误不轮换', config)),
    /HTTP 401/
  );
  assert.deepEqual(tried, ['tok-auth-fail']);
});

test('splitTextForWechat splits >12,000 UTF-8 bytes cleanly with suffixes and preserves multi-byte Chinese characters', () => {
  assert.equal(TEXT_MAX_BYTES, 12000);
  const sentence = '这是一段用于测试超长微信消息安全切分的中文句子，确保不会把多字节汉字从中间截断。';
  const paragraph = Array.from({ length: 8 }, (_, i) => `第${i + 1}句：${sentence}`).join('');
  const longText = Array.from({ length: 18 }, (_, i) => `【段落${i + 1}】${paragraph}`).join('\n\n');

  assert.ok(Buffer.byteLength(longText, 'utf8') > TEXT_MAX_BYTES);
  const parts = splitTextForWechat(longText);
  assert.equal(parts.length, 2);
  assert.match(parts[0], /\n（1\/2）$/);
  assert.match(parts[1], /\n（2\/2）$/);

  for (const part of parts) {
    assert.ok(Buffer.byteLength(part, 'utf8') <= TEXT_MAX_BYTES);
    assert.equal(part.includes('\uFFFD'), false);
  }

  const rejoined = parts.map((p) => p.replace(/\n（\d+\/\d+）$/, '')).join('\n\n');
  assert.equal(rejoined, longText);
});
