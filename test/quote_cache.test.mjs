import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildQuoteEntry,
  formatQuotedMessageContext,
  insertBuiltQuoteEntry,
  loadQuoteCache,
  parseIlinkJson,
  recordQuoteEntries,
  recordQuoteEntry,
  resolveQuotedMessage,
} from '../core/quote_cache.js';

function makeTempBotDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-quote-test-'));
  fs.mkdirSync(path.join(dir, 'data', 'downloads', 'wechat'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'images'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'secrets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'state'), { recursive: true });
  return dir;
}

test('parseIlinkJson preserves 64-bit WeChat message_id and msg_id digits verbatim', () => {
  const raw = '{"ret":0,"msgs":[{"message_id":7491827364518273645,"svr_id":8491827364518273649,"item_list":[{"type":1,"ref_msg":{"msg_id":7491827364518273641,"title":"[图片]"}}]}]}';
  const parsed = parseIlinkJson(raw);
  assert.equal(parsed.msgs[0].message_id, '7491827364518273645');
  assert.equal(parsed.msgs[0].svr_id, '8491827364518273649');
  assert.equal(parsed.msgs[0].item_list[0].ref_msg.msg_id, '7491827364518273641');
});

test('resolves quoted user image and bot-generated image across turns with 64-bit IDs', async (t) => {
  const botDir = makeTempBotDir();
  t.after(() => fs.rmSync(botDir, { recursive: true, force: true }));

  const userImg = path.join(botDir, 'data', 'downloads', 'wechat', 'wx_1_photo.jpg');
  const botImg = path.join(botDir, 'data', 'images', 'poster_v1.jpg');
  fs.writeFileSync(userImg, 'fake-jpeg-user');
  fs.writeFileSync(botImg, 'fake-jpeg-bot');

  recordQuoteEntry(botDir, {
    messageId: '7491827364518273641',
    from: 'user',
    text: '帮我看下这张截图',
    images: [userImg],
  });
  recordQuoteEntry(botDir, {
    messageId: '7491827364518273642',
    svrId: '9911223344556677889',
    from: 'bot',
    text: '[图片]',
    images: [botImg],
  });

  const resUser = await resolveQuotedMessage(
    { message_item: { msg_id: '7491827364518273641' }, title: '[图片]' },
    { botDir },
  );
  assert.equal(resUser.hit, true);
  assert.deepEqual(resUser.images, [userImg]);
  const ctxUser = formatQuotedMessageContext(resUser);
  assert.match(ctxUser, /引用历史图片文件:/);
  assert.ok(ctxUser.includes(userImg));

  // Resolve bot-sent image via svr_id
  const resBot = await resolveQuotedMessage(
    { svr_id: '9911223344556677889', title: '[图片]' },
    { botDir },
  );
  assert.equal(resBot.hit, true);
  assert.equal(resBot.from, 'bot');
  assert.deepEqual(resBot.images, [botImg]);
  const ctxBot = formatQuotedMessageContext(resBot);
  assert.match(ctxBot, /机器人此前发送/);
  assert.ok(ctxBot.includes(botImg));
});

test('resolves same-batch quote, voice files, and selective partial_text', async (t) => {
  const botDir = makeTempBotDir();
  t.after(() => fs.rmSync(botDir, { recursive: true, force: true }));

  const voiceFile = path.join(botDir, 'data', 'downloads', 'wechat', 'wx_2_sample.silk');
  fs.writeFileSync(voiceFile, 'silk-bytes');

  const batchStore = { by_id: {}, by_svr: {} };
  insertBuiltQuoteEntry(
    batchStore,
    buildQuoteEntry({
      messageId: '10001',
      from: 'user',
      text: '今天天气真不错，适合出门跑步',
      voices: [{ path: voiceFile, text: '今天天气真不错，适合出门跑步' }],
    }),
  );

  const res = await resolveQuotedMessage(
    {
      msg_id: '10001',
      partial_text: { start: '今天天气', end: '出门跑步' },
    },
    { botDir, batchStore },
  );
  assert.equal(res.hit, true);
  assert.equal(res.voices.length, 1);
  assert.equal(res.voices[0].path, voiceFile);
  const ctx = formatQuotedMessageContext(res);
  assert.match(ctx, /引用局部选段/);
  assert.match(ctx, /引用历史语音原文件:/);
});

test('falls back to on-the-fly CDN download when cache misses and message_item carries image_item', async (t) => {
  const botDir = makeTempBotDir();
  t.after(() => fs.rmSync(botDir, { recursive: true, force: true }));

  const downloaded = path.join(botDir, 'data', 'downloads', 'wechat', 'wx_lazy.jpg');
  let downloadCalls = 0;
  const fakeDownload = async (_item, ext) => {
    downloadCalls += 1;
    assert.equal(ext, '.jpg');
    fs.writeFileSync(downloaded, 'decrypted-on-demand');
    return downloaded;
  };

  const refMsg = {
    msg_id: '555001',
    title: '[图片]',
    message_item: {
      type: 2,
      msg_id: '555001',
      image_item: { media: { encrypt_query_param: 'enc_q' } },
    },
  };

  const res1 = await resolveQuotedMessage(refMsg, { botDir, downloadMedia: fakeDownload });
  assert.equal(downloadCalls, 1);
  assert.deepEqual(res1.images, [downloaded]);

  // Second quote of the same message hits persisted cache without re-downloading
  const res2 = await resolveQuotedMessage(refMsg, { botDir, downloadMedia: fakeDownload });
  assert.equal(downloadCalls, 1);
  assert.deepEqual(res2.images, [downloaded]);
});

test('blocks sensitive paths, external symlinks, and self-heals on corrupt quote_cache.json', async (t) => {
  const botDir = makeTempBotDir();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-outside-'));
  t.after(() => {
    fs.rmSync(botDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const secretFile = path.join(botDir, 'data', 'secrets', 'api.json');
  const configFile = path.join(botDir, 'config.json');
  const outsideFile = path.join(outsideDir, 'leak.jpg');
  const escapeLink = path.join(botDir, 'data', 'images', 'escape.jpg');
  fs.writeFileSync(secretFile, '{}');
  fs.writeFileSync(configFile, '{}');
  fs.writeFileSync(outsideFile, 'outside');
  fs.symlinkSync(outsideFile, escapeLink);

  recordQuoteEntries(botDir, [
    { messageId: 'sec-1', images: [secretFile, configFile, escapeLink] },
  ]);

  const res = await resolveQuotedMessage({ msg_id: 'sec-1', title: 'test' }, { botDir });
  assert.deepEqual(res.images, []);

  // Corrupt cache degrades gracefully instead of throwing
  fs.writeFileSync(path.join(botDir, 'data', 'state', 'quote_cache.json'), '{broken json');
  const empty = loadQuoteCache(botDir);
  assert.deepEqual(empty, { version: 1, by_id: {}, by_svr: {} });
});

test('prunes expired entries and enforces maxEntries cap', (t) => {
  const botDir = makeTempBotDir();
  t.after(() => fs.rmSync(botDir, { recursive: true, force: true }));

  const now = 1_800_000_000_000;
  recordQuoteEntries(
    botDir,
    [
      { messageId: 'expired-1', text: 'old', at: now - 20 * 86400 * 1000 },
      { messageId: 'fresh-1', text: 'k1', at: now - 3000 },
      { messageId: 'fresh-2', text: 'k2', at: now - 2000 },
      { messageId: 'fresh-3', text: 'k3', at: now - 1000 },
    ],
    { nowMs: now, maxEntries: 2, ttlMs: 14 * 86400 * 1000 },
  );

  const cache = loadQuoteCache(botDir);
  assert.deepEqual(Object.keys(cache.by_id).sort(), ['fresh-2', 'fresh-3']);
});
