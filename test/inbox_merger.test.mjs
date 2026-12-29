import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  enqueueInbox,
  listPending,
  claimInbox,
  finishInbox,
  retryOrFailInbox,
  requeueProcessing,
  messageIdFromFileName,
  markMediaDownloading,
  hasMediaDownloading,
  clearMediaDownloading,
} from '../core/inbox.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

test('enqueueInbox orders pending tasks chronologically by create_time_ms', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());
  process.chdir(sb.botDir);

  enqueueInbox({
    message_id: 'msg-later',
    create_time_ms: 1700000005000,
    from_user_id: 'user_001',
    message_text: 'later message',
  });
  enqueueInbox({
    message_id: 'msg-earlier',
    create_time_ms: 1700000001000,
    from_user_id: 'user_001',
    message_text: 'earlier message',
  });
  enqueueInbox({
    message_id: 'msg-middle',
    create_time_ms: 1700000003000,
    from_user_id: 'user_001',
    message_text: 'middle message',
  });

  const pending = listPending();
  assert.deepEqual(pending.map(messageIdFromFileName), ['msg-earlier', 'msg-middle', 'msg-later']);

  const claimed = claimInbox(pending[0]);
  finishInbox(claimed);
  assert.deepEqual(listPending().map(messageIdFromFileName), ['msg-middle', 'msg-later']);
});

test('claimInbox moves tasks to processing and requeueProcessing recovers them on restart', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());
  process.chdir(sb.botDir);

  enqueueInbox({ message_id: 'crash-1', create_time_ms: 1700000010000, from_user_id: 'user_001', message_text: 'one' });
  enqueueInbox({ message_id: 'crash-2', create_time_ms: 1700000011000, from_user_id: 'user_001', message_text: 'two' });

  const initial = listPending();
  assert.equal(initial.length, 2);

  const claimed1 = claimInbox(initial[0]);
  const claimed2 = claimInbox(initial[1]);
  assert.equal(fs.existsSync(claimed1), true);
  assert.equal(fs.existsSync(claimed2), true);
  assert.deepEqual(listPending(), []);

  const recovered = requeueProcessing();
  assert.equal(recovered, 2);
  assert.deepEqual(listPending().map(messageIdFromFileName), ['crash-1', 'crash-2']);
  assert.equal(fs.existsSync(claimed1), false);
  assert.equal(fs.existsSync(claimed2), false);
});

test('retryOrFailInbox retries twice and moves task to failed directory on third failure', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());
  process.chdir(sb.botDir);

  enqueueInbox({
    message_id: 'flaky-msg',
    create_time_ms: 1700000020000,
    from_user_id: 'user_001',
    message_text: 'needs retries',
  });

  for (let expectedAttempt = 1; expectedAttempt <= 2; expectedAttempt++) {
    const [fileName] = listPending();
    assert.ok(fileName);
    const claimedPath = claimInbox(fileName);
    const task = JSON.parse(fs.readFileSync(claimedPath, 'utf8'));
    const outcome = retryOrFailInbox(claimedPath, task, 3);
    assert.equal(outcome, 'retry');
    assert.equal(listPending().length, 1);

    const pendingTask = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'inbox', 'pending', fileName), 'utf8'));
    assert.equal(pendingTask.attempts, expectedAttempt);
  }

  const [thirdFile] = listPending();
  const thirdClaimed = claimInbox(thirdFile);
  const thirdTask = JSON.parse(fs.readFileSync(thirdClaimed, 'utf8'));
  const finalOutcome = retryOrFailInbox(thirdClaimed, thirdTask, 3);

  assert.equal(finalOutcome, 'failed');
  assert.deepEqual(listPending(), []);
  const failedFiles = fs.readdirSync(path.join(sb.botDir, 'data', 'inbox', 'failed'));
  assert.deepEqual(failedFiles, [thirdFile]);
  const failedPayload = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'inbox', 'failed', thirdFile), 'utf8'));
  assert.equal(failedPayload.message_id, 'flaky-msg');
});

test('media download markers track per-user in-flight downloads, expire by age, and clear cleanly', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());
  process.chdir(sb.botDir);

  assert.equal(hasMediaDownloading('user_001'), false);

  const marker = markMediaDownloading('media-001', 'user_001');
  assert.equal(hasMediaDownloading('user_001'), true);
  assert.equal(hasMediaDownloading('user_002'), false);
  assert.equal(hasMediaDownloading(), true);

  const expiredTime = new Date(Date.now() - 5000);
  fs.utimesSync(marker, expiredTime, expiredTime);
  assert.equal(hasMediaDownloading('user_001', 1000), false);
  assert.equal(fs.existsSync(marker), false);

  const activeMarker = markMediaDownloading('media-002', 'user_001');
  assert.equal(hasMediaDownloading('user_001'), true);
  clearMediaDownloading(activeMarker);
  assert.equal(hasMediaDownloading('user_001'), false);
});

test('mergeTasks and buildTurnPrompts preserve voice_files metadata without breaking instant commands', async () => {
  const { buildTurnPrompts } = await import('../core/brains/index.js');
  const { isInstantMessage, mergeTasks } = await import('../core/routine/merger.js');
  assert.equal(isInstantMessage('查额度'), true);
  const merged = mergeTasks([
    {
      message_id: 'm1',
      from_user_id: 'u1',
      message_text: '今天天气真不错',
      context_token: 'ct1',
      voice_files: [{ path: '/tmp/demo-bot/data/downloads/wechat/wx_1.silk', text: '今天天气真不错' }],
    },
    {
      message_id: 'm2',
      from_user_id: 'u1',
      message_text: '用刚才那条语音的声音读一段话',
      context_token: 'ct2',
    },
  ], '用户');
  assert.equal(merged.voice_files?.length, 1);
  assert.equal(merged.voice_files[0].path, '/tmp/demo-bot/data/downloads/wechat/wx_1.silk');

  const pWithVoice = buildTurnPrompts({
    brainId: 'agy',
    currentConvId: null,
    messageText: merged.message_text,
    voiceFiles: merged.voice_files,
  });
  assert.match(pWithVoice.promptTail, /\[本轮用户微信语音原文件: \/tmp\/demo-bot\/data\/downloads\/wechat\/wx_1\.silk/);

  const pPlain = buildTurnPrompts({
    brainId: 'agy',
    currentConvId: null,
    messageText: '普通文本消息',
  });
  assert.doesNotMatch(pPlain.promptTail, /本轮用户微信语音原文件/);
});
