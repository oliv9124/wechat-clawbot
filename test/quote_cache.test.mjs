import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildQuoteEntry,
  formatQuotedMessageContext,
  insertBuiltQuoteEntry,
  isSafeQuotedMediaPath,
  loadQuoteCache,
  parseIlinkJson,
  recordQuoteEntries,
  recordQuoteEntry,
  resolveQuotedMessage,
} from '../core/quote_cache.js';

function makeTempBotDir() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-quote-suite-'));
  const dir = path.join(parent, 'bots', 'demo-bot');
  fs.mkdirSync(path.join(dir, 'data', 'downloads', 'wechat'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'images'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'secrets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'skills', 'douyin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'clipper', 'cloud_index'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'clipper', 'cloud_cuts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'state'), { recursive: true });
  return { parent, dir };
}

test('parseIlinkJson preserves 64-bit WeChat message_id and msg_id digits verbatim', () => {
  const raw = '{"ret":0,"msgs":[{"message_id":7491827364518273645,"svr_id":8491827364518273649,"item_list":[{"type":1,"ref_msg":{"msg_id":7491827364518273641,"title":"[图片]"}}]}]}';
  const parsed = parseIlinkJson(raw);
  assert.equal(parsed.msgs[0].message_id, '7491827364518273645');
  assert.equal(parsed.msgs[0].svr_id, '8491827364518273649');
  assert.equal(parsed.msgs[0].item_list[0].ref_msg.msg_id, '7491827364518273641');
});

test('resolves quoted user image and bot-generated image across turns with 64-bit IDs without float bucket collision', async (t) => {
  const { parent, dir: botDir } = makeTempBotDir();
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));

  const userImg = path.join(botDir, 'data', 'downloads', 'wechat', 'wx_1_photo.jpg');
  const botImg = path.join(botDir, 'data', 'images', 'poster_v1.jpg');
  const msgBImg = path.join(botDir, 'data', 'downloads', 'wechat', 'wx_2_dog.jpg');
  fs.writeFileSync(userImg, 'fake-jpeg-user');
  fs.writeFileSync(botImg, 'fake-jpeg-bot');

  const idA = '7544779535337684101';
  const idB = '7544779535337684202'; // Same IEEE-754 Number() bucket (7544779535337684000) as idA!
  assert.equal(Number(idA), Number(idB));

  recordQuoteEntry(botDir, {
    messageId: idA,
    from: 'user',
    text: 'Message A: cute cat photo',
    images: [userImg],
  });
  recordQuoteEntry(botDir, {
    messageId: '7491827364518273642',
    svrId: '9911223344556677889',
    from: 'bot',
    text: '[图片]',
    images: [botImg],
  });

  // Exact quote of idA hits idA
  const resA = await resolveQuotedMessage(
    { message_item: { msg_id: idA }, title: '[图片]' },
    { botDir },
  );
  assert.equal(resA.hit, true);
  assert.deepEqual(resA.images, [userImg]);

  // Quote of uncached sibling idB in the same IEEE-754 float bucket MUST NOT collide with idA!
  let cdnCalls = 0;
  const resB = await resolveQuotedMessage(
    {
      msg_id: idB,
      title: '[图片]',
      message_item: {
        type: 2,
        msg_id: idB,
        image_item: { media: { encrypt_query_param: 'enc_b' } },
      },
    },
    {
      botDir,
      downloadMedia: async () => {
        cdnCalls += 1;
        fs.writeFileSync(msgBImg, 'dog-bytes');
        return msgBImg;
      },
    },
  );
  assert.equal(resB.hit, false);
  assert.equal(cdnCalls, 1);
  assert.deepEqual(resB.images, [msgBImg]);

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

test('resolves same-batch quote, voice files, selective partial_text, and preserves inline voice_item.text on CDN failure', async (t) => {
  const { parent, dir: botDir } = makeTempBotDir();
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));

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

  // Uncached voice quote where CDN audio download fails MUST still preserve inline voice_item.text
  const resVoiceFallback = await resolveQuotedMessage(
    {
      msg_id: '888999',
      message_item: {
        type: 3,
        msg_id: '888999',
        voice_item: {
          text: '明天上午九点提醒我复盘项目',
          media: { encrypt_query_param: 'expired_audio' },
        },
      },
    },
    {
      botDir,
      downloadMedia: async () => null,
    },
  );
  assert.ok(resVoiceFallback);
  assert.equal(resVoiceFallback.quotedText, '明天上午九点提醒我复盘项目');
  assert.deepEqual(resVoiceFallback.voices, []);
});

test('strict media allowlist blocks non-standard credential paths & symlinks while allowing cloud_cuts and same-UID /tmp media', async (t) => {
  const { parent, dir: botDir } = makeTempBotDir();
  const siblingBot = path.join(parent, 'bots', 'other-bot', 'data', 'images');
  fs.mkdirSync(siblingBot, { recursive: true });
  const tmpDeliverable = path.join(os.tmpdir(), `clawbot-tmp-clip-${process.pid}-${Date.now()}.mp4`);
  t.after(() => {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(tmpDeliverable, { force: true });
  });

  const photoApiCred = path.join(botDir, 'data', 'photo_api.json');
  const skillCookie = path.join(botDir, 'data', 'skills', 'douyin', 'cookie.txt');
  const dotBridgeAuth = path.join(botDir, 'data', 'clipper', 'cloud_index', '.bridge_auth.json');
  const configFile = path.join(botDir, 'config.json');
  const siblingImg = path.join(siblingBot, 'other.jpg');
  const escapeLink = path.join(botDir, 'data', 'images', 'escape.jpg');
  const validCut = path.join(botDir, 'data', 'clipper', 'cloud_cuts', 'cut_01.mp4');

  for (const p of [photoApiCred, skillCookie, dotBridgeAuth, configFile, siblingImg, validCut, tmpDeliverable]) {
    fs.writeFileSync(p, 'dummy-content');
  }
  fs.symlinkSync(siblingImg, escapeLink);

  assert.equal(isSafeQuotedMediaPath(photoApiCred, botDir), false);
  assert.equal(isSafeQuotedMediaPath(skillCookie, botDir), false);
  assert.equal(isSafeQuotedMediaPath(dotBridgeAuth, botDir), false);
  assert.equal(isSafeQuotedMediaPath(configFile, botDir), false);
  assert.equal(isSafeQuotedMediaPath(siblingImg, botDir), false);
  assert.equal(isSafeQuotedMediaPath(escapeLink, botDir), false);
  assert.equal(isSafeQuotedMediaPath(validCut, botDir), true);
  assert.equal(isSafeQuotedMediaPath(tmpDeliverable, botDir), true);

  recordQuoteEntries(botDir, [
    {
      messageId: 'sec-1',
      files: [
        { path: photoApiCred, name: 'photo_api.json' },
        { path: skillCookie, name: 'cookie.txt' },
        { path: dotBridgeAuth, name: '.bridge_auth.json' },
        { path: validCut, name: 'cut_01.mp4' },
        { path: tmpDeliverable, name: 'clip.mp4' },
      ],
      images: [escapeLink],
    },
  ]);

  const res = await resolveQuotedMessage({ msg_id: 'sec-1', title: 'test' }, { botDir });
  assert.deepEqual(res.images, []);
  assert.deepEqual(res.files.map((f) => f.path), [validCut, tmpDeliverable]);

  // Corrupt cache degrades gracefully instead of throwing
  fs.writeFileSync(path.join(botDir, 'data', 'state', 'quote_cache.json'), '{broken json');
  const empty = loadQuoteCache(botDir);
  assert.deepEqual(empty, { version: 1, by_id: {}, by_svr: {} });
});

test('prunes expired entries and enforces maxEntries cap', (t) => {
  const { parent, dir: botDir } = makeTempBotDir();
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));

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
