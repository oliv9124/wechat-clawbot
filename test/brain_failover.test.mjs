import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';
import {
  BrainQuotaCircuit,
  DEFAULT_QUOTA_COOLDOWN_MS,
  classifyQuotaError,
  clearBrainQuotaHit,
  formatFailoverNotice,
  getBrainQuotaState,
  isBrainQuotaBlocked,
  parseQuotaResetMs,
  recordBrainQuotaHit,
  selectCandidateBrains,
} from '../core/brains/failover.js';
import {
  buildTurnPrompts,
  executeBrainTurn,
  saveTurnConversation,
} from '../core/brains/index.js';
import { callAiCopy } from '../core/ai_copy.js';
import {
  brainCommandReply,
  formatTurnErrorReply,
  parseBrainCommand,
} from '../core/routine/commands.js';
import { newReplyTagsFile, readStateAt, writeStateAt } from '../core/routine/delivery.js';

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test('BrainQuotaCircuit handles agy_quota.json, codex_quota.json rate_limits + 429 hits, 15m probe cooldown, and <2ms disk reads', async (t) => {
  const origCwd = process.cwd();
  const sb = createSandboxEnv({ botName: 'circuit-bot' });
  process.chdir(sb.botDir);
  t.after(() => {
    process.chdir(origCwd);
    return sb.cleanup();
  });

  const now = 1_760_000_000_000;
  assert.equal(DEFAULT_QUOTA_COOLDOWN_MS, 15 * 60 * 1000);
  const circuit = new BrainQuotaCircuit({ botRoot: sb.botDir });

  // Healthy by default with 0 disk writes on clearHit
  assert.equal(circuit.isBlocked('agy', now), false);
  assert.equal(circuit.isBlocked('codex', now), false);
  assert.equal(clearBrainQuotaHit('agy', sb.botDir, now), false);

  // Exact resets_at window on agy
  writeStateAt('agy_quota', {
    hit_at: now - 30_000,
    resets_at: now + 3600_000,
    message: 'RESOURCE_EXHAUSTED: Resets in 1h',
  }, sb.botDir);
  assert.equal(isBrainQuotaBlocked('agy', sb.botDir, now), true);
  // Once resets_at <= now, unblocked immediately even if now - hit_at < 15m
  assert.equal(isBrainQuotaBlocked('agy', sb.botDir, now + 3600_000), false);
  writeStateAt('agy_quota', { hit_at: now - 1000, resets_at: now - 1 }, sb.botDir);
  assert.equal(isBrainQuotaBlocked('agy', sb.botDir, now), false);

  // Null resets_at -> 15-minute probe cooldown, then unblocked for single probe and cleared on success
  recordBrainQuotaHit('agy', { hitAt: now, resetsAt: null, message: 'quota reached without timer' }, sb.botDir, now);
  assert.equal(isBrainQuotaBlocked('agy', sb.botDir, now + 14 * 60_000), true);
  assert.equal(isBrainQuotaBlocked('agy', sb.botDir, now + 15 * 60_000), false);
  assert.equal(clearBrainQuotaHit('agy', sb.botDir, now + 15 * 60_000 + 100), true);
  const clearedAgy = getBrainQuotaState('agy', sb.botDir, now + 15 * 60_000 + 100);
  assert.equal(clearedAgy.blocked, false);
  assert.equal(clearedAgy.hitAt, null);
  assert.equal(clearedAgy.resetsAt, null);

  // codex_quota.json rate_limits window (resets_at stored in seconds)
  const codexResetSec = Math.floor((now + 1800_000) / 1000);
  writeStateAt('codex_quota', {
    primary: { used_percent: 100, resets_at: codexResetSec },
    secondary: { used_percent: 42, resets_at: codexResetSec + 86400 },
  }, sb.botDir);
  assert.equal(isBrainQuotaBlocked('codex', sb.botDir, now), true);
  assert.equal(isBrainQuotaBlocked('codex', sb.botDir, codexResetSec * 1000 + 1000), false);

  // codex mid-turn 429 hit when codex_quota.json has no rate_limits window yet
  fs.rmSync(path.join(sb.botDir, 'data', 'state', 'codex_quota.json'), { force: true });
  recordBrainQuotaHit('codex', { hitAt: now, resetsAt: null, message: '429 Too Many Requests' }, sb.botDir, now);
  assert.equal(isBrainQuotaBlocked('codex', sb.botDir, now + 60_000), true);
  assert.equal(isBrainQuotaBlocked('codex', sb.botDir, now + DEFAULT_QUOTA_COOLDOWN_MS), false);
  clearBrainQuotaHit('codex', sb.botDir, now + DEFAULT_QUOTA_COOLDOWN_MS);
  assert.equal(isBrainQuotaBlocked('codex', sb.botDir, now + DEFAULT_QUOTA_COOLDOWN_MS), false);

  // Duration parser supports both "Resets in 2h15m" and "reset after 2h15m"
  assert.equal(
    parseQuotaResetMs('You have exhausted your capacity on this model. Your quota will reset after 2h15m', now),
    now + (2 * 3600 + 15 * 60) * 1000
  );
  assert.equal(
    parseQuotaResetMs('RESOURCE_EXHAUSTED: Individual quota reached. Resets in 45m 10s', now),
    now + (45 * 60 + 10) * 1000
  );
  assert.equal(classifyQuotaError(Object.assign(new Error('401 unauthorized'), { agentFailure: 'auth' }), 'agy', now), null);

  // Candidate ordering & all-blocked earliest-expiry last-resort probe
  const ordered = selectCandidateBrains({
    preferredBrain: 'claude',
    defaultBrain: 'agy',
    allowedBrains: ['agy', 'gemini', 'claude', 'codex'],
    botRoot: sb.botDir,
    now,
  });
  assert.deepEqual([...ordered], ['claude', 'agy', 'codex', 'gemini']);
  assert.equal(ordered.preSkipped, false);
  assert.equal(ordered.allBlocked, false);

  recordBrainQuotaHit('agy', { hitAt: now, resetsAt: now + 7200_000 }, sb.botDir, now);
  recordBrainQuotaHit('codex', { hitAt: now, resetsAt: now + 1200_000 }, sb.botDir, now);
  const allBlockedSel = selectCandidateBrains({
    preferredBrain: 'agy',
    defaultBrain: 'agy',
    allowedBrains: ['agy', 'codex'],
    botRoot: sb.botDir,
    now,
  });
  assert.deepEqual([...allBlockedSel], ['codex']);
  assert.equal(allBlockedSel.allBlocked, true);
  assert.equal(allBlockedSel.preSkipped, true);
  assert.equal(allBlockedSel.earliestResetAt, now + 1200_000);

  // Disk overhead micro-benchmark (< 2 ms median)
  const samples = [];
  for (let i = 0; i < 40; i++) {
    const t0 = performance.now();
    selectCandidateBrains({
      preferredBrain: 'agy',
      defaultBrain: 'agy',
      allowedBrains: ['agy', 'codex'],
      botRoot: sb.botDir,
      now,
    });
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  assert.ok(samples[20] < 2, `Expected median selectCandidateBrains < 2ms, got ${samples[20].toFixed(3)}ms`);
});

test('executeBrainTurn & saveTurnConversation handle agy->codex failover, 0-spawn cooldown pre-skip, context isolation, and auto-recovery', async (t) => {
  const origCwd = process.cwd();
  const sb = createSandboxEnv({ botName: 'failover-sym-bot' });
  process.chdir(sb.botDir);
  t.after(() => {
    process.chdir(origCwd);
    return sb.cleanup();
  });

  const agyLog = path.join(sb.tmpDir, 'agy-unit.jsonl');
  const codexLog = path.join(sb.tmpDir, 'codex-unit.jsonl');
  const agyModeFile = path.join(sb.tmpDir, 'agy-unit-mode.txt');
  fs.writeFileSync(agyModeFile, 'quota_exhausted', 'utf8');

  const rulesDir = path.join(sb.botDir, '.agents', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const ruleFile = path.join(rulesDir, 'concise.md');
  fs.writeFileSync(ruleFile, '始终用中文要点作答 [UNIT-RULE-V1]', 'utf8');

  // Pre-seed agy conversation and brain.mode = 'agy'
  writeStateAt('routine', {
    conversation_id: 'agy-conv-keep-100',
    conversation_started_at: Date.now(),
    conversation_tokens: 900,
  }, sb.botDir);
  writeStateAt('brain', { mode: 'agy', changed_at: Date.now() }, sb.botDir);

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const mode = fs.readFileSync(${JSON.stringify(agyModeFile)}, 'utf8').trim();
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const promptText = rawStdin ? JSON.parse(rawStdin)?.message?.content?.[0]?.text || '' : '';
fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ mode, args, promptText }) + '\\n', 'utf8');
if (mode === 'quota_exhausted') {
  process.stderr.write('You have exhausted your capacity on this model. Your quota will reset after 2h15m\\n');
  process.exit(1);
}
if (mode === 'non_quota_error') {
  process.stderr.write('Fatal ECONNRESET upstream proxy socket closed\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'agy-conv-keep-100',
    response: 'Antigravity 主脑回复正常',
    usage: { input_tokens: 100, output_tokens: 20 }
  }
}) + '\\n');
`
  );

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const promptText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-backup-200' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 备脑回复成功' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 140, cached_input_tokens: 0, output_tokens: 22 } }) + '\\n');
`
  );

  const rawConfig = { default_brain: 'agy', allowed_brains: ['agy', 'codex'] };
  const env = sb.env({ HOME: sb.tmpDir, USERPROFILE: sb.tmpDir, CLAWBOT_CODEX_HOME: path.join(sb.tmpDir, '.codex') });

  // Turn 1: agy hits quota -> fails over mid-turn to codex
  const p1 = buildTurnPrompts({
    brainId: 'agy',
    currentConvId: 'agy-conv-keep-100',
    messageText: '帮我总结今日待办',
    botRoot: sb.botDir,
  });
  const res1 = await executeBrainTurn({
    brainId: 'agy',
    fullMessage: p1.fullMessage,
    currentConvId: 'agy-conv-keep-100',
    freshMessage: p1.freshMessage,
    replyTagsFile: newReplyTagsFile(sb.botDir),
    useMainConversation: true,
    promptHead: p1.promptHead,
    promptTail: p1.promptTail,
    freshRecent: p1.freshRecent,
    botRoot: sb.botDir,
    rawConfig,
    env,
  });
  saveTurnConversation(res1, {
    useMainConversation: true,
    sameGeneration: true,
    currentConvId: 'agy-conv-keep-100',
    memoryHash: p1.memoryHash,
    botRoot: sb.botDir,
  });

  assert.equal(res1.brain, 'codex');
  assert.equal(res1.reply, 'Codex 备脑回复成功');
  assert.equal(res1.failover?.from, 'agy');
  assert.equal(res1.failover?.to, 'codex');
  assert.equal(res1.failover?.reason, 'quota');
  assert.equal(res1.failover?.pre_skipped, false);
  assert.ok(Number.isFinite(res1.failover?.resets_at));
  assert.match(res1.notice || '', /（注：Antigravity 额度冷却中，已自动切至 Codex 处理，预计 .* 自动切回）/);

  // Verify strict cross-brain isolation: agy conv untouched, codex conv & rules hash persisted, brain.mode still 'agy'
  assert.equal(readStateAt('routine', sb.botDir).conversation_id, 'agy-conv-keep-100');
  assert.equal(readStateAt('codex', sb.botDir).conversation_id, 'codex-thread-backup-200');
  assert.ok(readStateAt('codex', sb.botDir).memory_hash);
  assert.notEqual(readStateAt('codex', sb.botDir).memory_hash, p1.memoryHash);
  assert.equal(readStateAt('brain', sb.botDir).mode, 'agy');

  const codexCalls1 = readJsonl(codexLog);
  assert.equal(codexCalls1.length, 1);
  assert.equal(codexCalls1[0].args.includes('agy-conv-keep-100'), false);
  assert.equal(codexCalls1[0].promptText.includes('[UNIT-RULE-V1]'), true);

  // Turn 2 (during cooldown): pre-skips agy with 0 agy spawns and silent notice === null
  const agyCountBeforeTurn2 = readJsonl(agyLog).length;
  const p2 = buildTurnPrompts({
    brainId: 'agy',
    currentConvId: 'agy-conv-keep-100',
    messageText: '继续补充第二条',
    botRoot: sb.botDir,
  });
  const res2 = await executeBrainTurn({
    brainId: 'agy',
    fullMessage: p2.fullMessage,
    currentConvId: 'agy-conv-keep-100',
    freshMessage: p2.freshMessage,
    replyTagsFile: newReplyTagsFile(sb.botDir),
    useMainConversation: true,
    promptHead: p2.promptHead,
    promptTail: p2.promptTail,
    freshRecent: p2.freshRecent,
    botRoot: sb.botDir,
    rawConfig,
    env,
  });
  assert.equal(readJsonl(agyLog).length, agyCountBeforeTurn2, 'Blocked agy must have 0 spawns during cooldown');
  assert.equal(res2.brain, 'codex');
  assert.equal(res2.failover?.pre_skipped, true);
  assert.equal(res2.notice, null);

  const codexCalls2 = readJsonl(codexLog);
  assert.equal(codexCalls2[1].args.includes('resume'), true);
  assert.equal(codexCalls2[1].args.includes('codex-thread-backup-200'), true);
  // Rules unchanged -> codex resume skips redundant <bot_rules>
  assert.equal(codexCalls2[1].promptText.includes('<bot_rules>'), false);

  // Turn 2b: modify rule during cooldown -> codex resume re-injects updated <bot_rules>
  fs.writeFileSync(ruleFile, '始终用中文要点作答 [UNIT-RULE-V2]', 'utf8');
  await executeBrainTurn({
    brainId: 'agy',
    fullMessage: p2.fullMessage,
    currentConvId: 'agy-conv-keep-100',
    freshMessage: p2.freshMessage,
    replyTagsFile: newReplyTagsFile(sb.botDir),
    useMainConversation: true,
    promptHead: p2.promptHead,
    promptTail: p2.promptTail,
    freshRecent: p2.freshRecent,
    botRoot: sb.botDir,
    rawConfig,
    env,
  });
  const codexCalls3 = readJsonl(codexLog);
  assert.equal(codexCalls3[2].promptText.includes('[UNIT-RULE-V2]'), true);

  // Turn 3: rewind agy_quota.json resets_at -> automatically recovers back to agy with original session
  fs.writeFileSync(agyModeFile, 'healthy', 'utf8');
  writeStateAt('agy_quota', { resets_at: Date.now() - 500 }, sb.botDir);
  const codexCountBeforeRecovery = readJsonl(codexLog).length;
  const res3 = await executeBrainTurn({
    brainId: 'agy',
    fullMessage: p2.fullMessage,
    currentConvId: 'agy-conv-keep-100',
    freshMessage: p2.freshMessage,
    replyTagsFile: newReplyTagsFile(sb.botDir),
    useMainConversation: true,
    promptHead: p2.promptHead,
    promptTail: p2.promptTail,
    freshRecent: p2.freshRecent,
    botRoot: sb.botDir,
    rawConfig,
    env,
  });
  assert.equal(res3.brain, 'agy');
  assert.equal(res3.reply, 'Antigravity 主脑回复正常');
  assert.equal(res3.failover, undefined);
  assert.equal(readJsonl(codexLog).length, codexCountBeforeRecovery);
  assert.equal(readStateAt('agy_quota', sb.botDir).hit_at, null);
  assert.equal(readStateAt('agy_quota', sb.botDir).resets_at, null);

  // Negative control: non-quota error must NOT trigger quota failover or poison agy_quota.json
  fs.writeFileSync(agyModeFile, 'non_quota_error', 'utf8');
  await assert.rejects(
    () => executeBrainTurn({
      brainId: 'agy',
      fullMessage: p2.fullMessage,
      currentConvId: null,
      freshMessage: p2.freshMessage,
      replyTagsFile: newReplyTagsFile(sb.botDir),
      useMainConversation: true,
      promptHead: p2.promptHead,
      promptTail: p2.promptTail,
      freshRecent: p2.freshRecent,
      botRoot: sb.botDir,
      rawConfig,
      env,
    }),
    /ECONNRESET/
  );
  assert.equal(isBrainQuotaBlocked('agy', sb.botDir), false);
  assert.equal(readJsonl(codexLog).length, codexCountBeforeRecovery);
});

test('reverse codex->agy failover preserves brain.mode=codex for automatic recovery, and dual-brain exhaustion reports clear recovery times', async (t) => {
  const origCwd = process.cwd();
  const sb = createSandboxEnv({ botName: 'reverse-bot' });
  process.chdir(sb.botDir);
  t.after(() => {
    process.chdir(origCwd);
    return sb.cleanup();
  });

  const codexModeFile = path.join(sb.tmpDir, 'codex-rev-mode.txt');
  const agyModeFile = path.join(sb.tmpDir, 'agy-rev-mode.txt');
  const codexCallsFile = path.join(sb.tmpDir, 'codex-rev.jsonl');
  fs.writeFileSync(codexModeFile, 'quota_429', 'utf8');
  fs.writeFileSync(agyModeFile, 'ok', 'utf8');

  writeStateAt('brain', { mode: 'codex', changed_at: Date.now() }, sb.botDir);
  writeStateAt('routine', {
    conversation_id: 'agy-own-conv-77',
    conversation_started_at: Date.now(),
    conversation_tokens: 500,
  }, sb.botDir);

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
const mode = fs.readFileSync(${JSON.stringify(codexModeFile)}, 'utf8').trim();
const args = process.argv.slice(2);
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(codexCallsFile)}, JSON.stringify({ mode, args }) + '\\n', 'utf8');
if (mode === 'quota_429') {
  process.stderr.write('429 Too Many Requests: usage limit reached. Resets in 30m\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-recovered-88' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 额度恢复后继续处理' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 90, output_tokens: 15 } }) + '\\n');
`
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const mode = fs.readFileSync(${JSON.stringify(agyModeFile)}, 'utf8').trim();
const args = process.argv.slice(2);
fs.readFileSync(0, 'utf8');
if (mode === 'quota_429') {
  process.stderr.write('RESOURCE_EXHAUSTED: Individual quota reached. Resets in 2h\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : 'agy-new',
    response: 'Antigravity 接管 GPT 请求',
    usage: { input_tokens: 80, output_tokens: 16 }
  }
}) + '\\n');
`
  );

  const rawConfig = { default_brain: 'agy', allowed_brains: ['agy', 'codex'] };
  const env = sb.env({ HOME: sb.tmpDir, USERPROFILE: sb.tmpDir, CLAWBOT_CODEX_HOME: path.join(sb.tmpDir, '.codex') });
  const prompts = buildTurnPrompts({
    brainId: 'codex',
    currentConvId: 'codex-thread-old-55',
    messageText: '用 Codex 处理这段分析',
    botRoot: sb.botDir,
  });

  // 1) codex -> agy mid-turn failover: uses agy's own conv ('agy-own-conv-77'), keeps brain.mode === 'codex'
  const r1 = await executeBrainTurn({
    brainId: 'codex',
    fullMessage: prompts.fullMessage,
    currentConvId: 'codex-thread-old-55',
    freshMessage: prompts.freshMessage,
    replyTagsFile: newReplyTagsFile(sb.botDir),
    useMainConversation: true,
    promptHead: prompts.promptHead,
    promptTail: prompts.promptTail,
    freshRecent: prompts.freshRecent,
    botRoot: sb.botDir,
    rawConfig,
    env,
  });
  assert.equal(r1.brain, 'agy');
  assert.equal(r1.conversationId, 'agy-own-conv-77');
  assert.equal(r1.failover?.from, 'codex');
  assert.equal(r1.failover?.to, 'agy');
  assert.equal(r1.failover?.pre_skipped, false);
  assert.match(r1.notice || '', /（注：Codex 额度冷却中，已自动切至 Antigravity 处理，预计 .* 自动切回）/);
  assert.equal(readStateAt('brain', sb.botDir).mode, 'codex');

  // 2) Cooldown turn: 0 codex spawns, notice === null
  const codexCallsBefore = readJsonl(codexCallsFile).length;
  const r2 = await executeBrainTurn({
    brainId: 'codex',
    fullMessage: prompts.fullMessage,
    currentConvId: 'codex-thread-old-55',
    freshMessage: prompts.freshMessage,
    replyTagsFile: newReplyTagsFile(sb.botDir),
    useMainConversation: true,
    promptHead: prompts.promptHead,
    promptTail: prompts.promptTail,
    freshRecent: prompts.freshRecent,
    botRoot: sb.botDir,
    rawConfig,
    env,
  });
  assert.equal(readJsonl(codexCallsFile).length, codexCallsBefore);
  assert.equal(r2.notice, null);

  // 3) Expire codex_quota.json resets_at -> recovers back to codex automatically!
  fs.writeFileSync(codexModeFile, 'ok', 'utf8');
  writeStateAt('codex_quota', { resets_at: Date.now() - 1000 }, sb.botDir);
  const r3 = await executeBrainTurn({
    brainId: 'codex',
    fullMessage: prompts.fullMessage,
    currentConvId: null,
    freshMessage: prompts.freshMessage,
    replyTagsFile: newReplyTagsFile(sb.botDir),
    useMainConversation: true,
    promptHead: prompts.promptHead,
    promptTail: prompts.promptTail,
    freshRecent: prompts.freshRecent,
    botRoot: sb.botDir,
    rawConfig,
    env,
  });
  assert.equal(r3.brain, 'codex');
  assert.equal(r3.reply, 'Codex 额度恢复后继续处理');

  // 4) Dual-brain simultaneous exhaustion -> single pass, clear recovery message, no misleading switch hint
  fs.writeFileSync(codexModeFile, 'quota_429', 'utf8');
  fs.writeFileSync(agyModeFile, 'quota_429', 'utf8');
  let dualErr = null;
  try {
    await executeBrainTurn({
      brainId: 'agy',
      fullMessage: prompts.fullMessage,
      currentConvId: null,
      freshMessage: prompts.freshMessage,
      replyTagsFile: newReplyTagsFile(sb.botDir),
      useMainConversation: true,
      promptHead: prompts.promptHead,
      promptTail: prompts.promptTail,
      freshRecent: prompts.freshRecent,
      botRoot: sb.botDir,
      rawConfig,
      env,
    });
  } catch (err) {
    dualErr = err;
  }
  assert.ok(dualErr);
  assert.equal(dualErr.allBrainsExhausted, true);
  assert.ok(Number.isFinite(dualErr.earliestResetsAt));
  const errReply = formatTurnErrorReply(dualErr, { rawConfig, isBackground: false });
  assert.match(errReply, /当前可用大脑额度均在冷却中，预计最快.*恢复/);
  assert.match(errReply, /Antigravity 预计.*恢复/);
  assert.match(errReply, /GPT 预计.*恢复/);
  assert.doesNotMatch(errReply, /急的话说「切到/);
});

test('callAiCopy degrades to deterministic fallback with 0 child spawns during primary brain cooldown and /brain renders cooldown health', async (t) => {
  const origCwd = process.cwd();
  const sb = createSandboxEnv({ botName: 'copy-and-cmd-bot' });
  process.chdir(sb.botDir);
  t.after(() => {
    process.chdir(origCwd);
    return sb.cleanup();
  });

  const spawnLog = path.join(sb.tmpDir, 'copy-spawns.jsonl');
  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      user_nickname: '用户',
      bot_name: '小助理',
      default_brain: 'agy',
      allowed_brains: ['agy', 'codex'],
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ bin: 'agy', args }) + '\\n', 'utf8');
if (args[0] === 'models') {
  process.stdout.write('gemini-2.5-pro\\tGemini 2.5 Pro\\n');
  process.exit(0);
}
fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'OK', response: 'LLM 实时润色文案' } }) + '\\n');
`
  );

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models') {
  process.stdout.write(JSON.stringify({
    models: [{ slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', priority: 1, supported_reasoning_levels: ['high'], default_reasoning_level: 'high' }],
  }) + '\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ bin: 'codex', args }) + '\\n', 'utf8');
process.exit(1);
`
  );

  const now = Date.now();
  const resetAt = now + 90 * 60_000;
  writeStateAt('agy_quota', { hit_at: now - 5000, resets_at: resetAt }, sb.botDir);

  const env = sb.env({ HOME: sb.tmpDir, USERPROFILE: sb.tmpDir });

  // 1) ai_copy during cooldown -> 0 spawns!
  const copyWeather = await callAiCopy(
    '你是用户的微信助理【小助理】，请根据实时天气写一条天气播报。天气数据：多云转晴 18~25°C。要求：简短。',
    { botRoot: sb.botDir, env, now }
  );
  assert.match(copyWeather, /多云转晴 18~25°C/);
  const copyCustomFallback = await callAiCopy('任意提示词', {
    botRoot: sb.botDir,
    env,
    now,
    fallbackText: '预设早安固定模板',
  });
  assert.equal(copyCustomFallback, '预设早安固定模板');
  assert.equal(readJsonl(spawnLog).length, 0, 'Expected 0 LLM spawns from callAiCopy while primary brain is quota-blocked');

  // 2) /brain command parsing and status output during cooldown
  assert.deepEqual(parseBrainCommand('/brain'), { kind: 'brain_menu' });
  assert.deepEqual(parseBrainCommand('大脑'), { kind: 'brain_menu' });

  const rawCfg = { default_brain: 'agy', allowed_brains: ['agy', 'codex'] };
  const brainPanel = await brainCommandReply(
    parseBrainCommand('/brain'),
    null,
    rawCfg,
    { botRoot: sb.botDir, env }
  );
  assert.match(brainPanel, /1\. Antigravity（模型：.*状态：额度冷却中，预计.*恢复） 👈 正在用/);
  assert.match(brainPanel, /2\. GPT（.*状态：正常）/);
  assert.match(brainPanel, /🔄 自动容灾生效中：首选 Antigravity 额度冷却中，当前消息暂由 Codex 接管，预计.*自动切回。/);
  assert.doesNotMatch(brainPanel, /Claude|Gemini/);

  // 3) Format failover notice sample verification
  const fixedNow = Date.UTC(2026, 11, 24, 7, 45, 0); // 15:45 Beijing time
  const fixedReset = Date.UTC(2026, 11, 24, 10, 0, 0); // 18:00 Beijing time
  assert.equal(
    formatFailoverNotice({ fromBrain: 'agy', toBrain: 'codex', resetsAt: fixedReset, now: fixedNow }),
    '（注：Antigravity 额度冷却中，已自动切至 Codex 处理，预计 18:00 自动切回）'
  );

  // 4) Once cooldown expires, callAiCopy resumes normal LLM generation with explicit gemini-4-hydrogen-medium
  clearBrainQuotaHit('agy', sb.botDir, now);
  const liveCopy = await callAiCopy('写一句问候', { botRoot: sb.botDir, env });
  assert.equal(liveCopy, 'LLM 实时润色文案');
  const spawns = readJsonl(spawnLog);
  assert.equal(spawns.length, 1);
  const modelFlagIdx = spawns[0].args.indexOf('--model');
  assert.notEqual(modelFlagIdx, -1, `Expected --model in callAiCopy args: ${JSON.stringify(spawns[0].args)}`);
  assert.equal(spawns[0].args[modelFlagIdx + 1], 'gemini-4-hydrogen-medium');
});

test('all-blocked quota cooldown executes 0 child spawns, preserves exact future resets_at on generic 429, and does not push 15m probe hit_at forward indefinitely', async (t) => {
  const origCwd = process.cwd();
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  process.chdir(sb.botDir);
  t.after(() => {
    process.chdir(origCwd);
    return sb.cleanup();
  });

  const spawnLog = path.join(sb.tmpDir, 'cooldown-wipe-spawns.jsonl');
  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ bin: 'agy' }) + '\\n', 'utf8');
process.stderr.write('429 Too Many Requests: rate limit exceeded\\n');
process.exit(1);
`
  );

  const env = sb.env({ HOME: sb.tmpDir, USERPROFILE: sb.tmpDir });
  const rawConfig = { default_brain: 'agy', allowed_brains: ['agy'] };
  const t0 = 1_760_000_000_000;
  const exactTwoHourReset = t0 + 2 * 3600_000;

  // Part A: Exact 2-hour resets_at must survive generic 429 hits AND executeBrainTurn must spawn 0 processes while all brains are blocked
  recordBrainQuotaHit(
    'agy',
    { hitAt: t0, resetsAt: exactTwoHourReset, message: 'Your quota will reset after 2h' },
    sb.botDir,
    t0
  );

  // Even a direct generic-429 recordBrainQuotaHit without reset timer must preserve the future resets_at
  const afterGenericHit = recordBrainQuotaHit(
    'agy',
    { hitAt: t0 + 10_000, resetsAt: null, message: '429 Too Many Requests: rate limit exceeded' },
    sb.botDir,
    t0 + 10_000
  );
  assert.equal(afterGenericHit.resetsAt, exactTwoHourReset);
  assert.equal(afterGenericHit.hitAt, t0);

  const prompts = buildTurnPrompts({
    brainId: 'agy',
    currentConvId: null,
    messageText: '还在冷却吗？',
    botRoot: sb.botDir,
  });

  for (const offsetMs of [10_000, 10 * 60_000, 40 * 60_000]) {
    let blockedErr = null;
    try {
      await executeBrainTurn({
        brainId: 'agy',
        fullMessage: prompts.fullMessage,
        currentConvId: null,
        freshMessage: prompts.freshMessage,
        replyTagsFile: newReplyTagsFile(sb.botDir),
        useMainConversation: true,
        promptHead: prompts.promptHead,
        promptTail: prompts.promptTail,
        freshRecent: prompts.freshRecent,
        botRoot: sb.botDir,
        rawConfig,
        env,
        now: t0 + offsetMs,
      });
    } catch (err) {
      blockedErr = err;
    }
    assert.ok(blockedErr, `Expected quota cooldown error at +${offsetMs}ms`);
    assert.equal(blockedErr.agentFailure, 'quota');
    assert.equal(blockedErr.brain, 'agy');
    assert.equal(blockedErr.allBrainsExhausted, true);
    assert.equal(blockedErr.earliestResetsAt, exactTwoHourReset);
  }

  assert.equal(readJsonl(spawnLog).length, 0, 'Expected 0 child spawns while all allowed brains are in quota cooldown');
  assert.equal(getBrainQuotaState('agy', sb.botDir, t0 + 40 * 60_000).resetsAt, exactTwoHourReset);

  // Part B: Pure 15-minute hit_at probe cooldown expires after 15m even if messages/hits arrive every 5 minutes
  clearBrainQuotaHit('agy', sb.botDir, t0 + 41 * 60_000);
  const tProbe = t0 + 50 * 60_000;
  recordBrainQuotaHit('agy', { hitAt: tProbe, resetsAt: null, message: '429 Too Many Requests' }, sb.botDir, tProbe);

  for (const offsetMin of [5, 10, 14]) {
    const curNow = tProbe + offsetMin * 60_000;
    recordBrainQuotaHit('agy', { hitAt: curNow, resetsAt: null, message: '429 Too Many Requests' }, sb.botDir, curNow);
    await assert.rejects(
      () =>
        executeBrainTurn({
          brainId: 'agy',
          fullMessage: prompts.fullMessage,
          currentConvId: null,
          freshMessage: prompts.freshMessage,
          replyTagsFile: newReplyTagsFile(sb.botDir),
          useMainConversation: true,
          promptHead: prompts.promptHead,
          promptTail: prompts.promptTail,
          freshRecent: prompts.freshRecent,
          botRoot: sb.botDir,
          rawConfig,
          env,
          now: curNow,
        }),
      (err) => err.agentFailure === 'quota' && err.allBrainsExhausted === true
    );
  }

  assert.equal(readJsonl(spawnLog).length, 0);
  assert.equal(getBrainQuotaState('agy', sb.botDir, tProbe + 14 * 60_000).hitAt, tProbe);
  assert.equal(getBrainQuotaState('agy', sb.botDir, tProbe + DEFAULT_QUOTA_COOLDOWN_MS).blocked, false);
});

test('callAiCopy records quota hit and degrades gracefully on non-agy (codex) and agy 429s without repeated spawns or fail_streak pollution', async (t) => {
  const origCwd = process.cwd();
  const sb = createSandboxEnv({ botName: 'demo-bot' });
  process.chdir(sb.botDir);
  t.after(() => {
    process.chdir(origCwd);
    return sb.cleanup();
  });

  const codexSpawnLog = path.join(sb.tmpDir, 'codex-aicopy-spawns.jsonl');
  const agySpawnLog = path.join(sb.tmpDir, 'agy-aicopy-spawns.jsonl');

  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      user_nickname: '主人',
      bot_name: '小助理',
      default_brain: 'codex',
      allowed_brains: ['codex', 'agy'],
    }),
    'utf8'
  );

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(codexSpawnLog)}, JSON.stringify({ bin: 'codex' }) + '\\n', 'utf8');
process.stderr.write('429 Too Many Requests: usage limit reached. Resets in 45m\\n');
process.exit(1);
`
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(agySpawnLog)}, JSON.stringify({ bin: 'agy' }) + '\\n', 'utf8');
process.stderr.write('RESOURCE_EXHAUSTED: Individual quota reached. Resets in 30m\\n');
process.exit(1);
`
  );

  const env = sb.env({
    HOME: sb.tmpDir,
    USERPROFILE: sb.tmpDir,
    CLAWBOT_CODEX_HOME: path.join(sb.tmpDir, '.codex'),
  });
  const baseNow = 1_760_100_000_000;

  // 1) Non-agy primary brain (codex): Call 1 spawns once, records codex_quota, returns fallback copy; Calls 2 & 3 do 0 spawns
  for (let callNum = 1; callNum <= 3; callNum++) {
    const text = await callAiCopy(
      '你是用户的微信助理【小助理】，请写一条天气播报。天气数据：晴 20~26°C。',
      {
        botRoot: sb.botDir,
        env,
        now: baseNow + callNum * 1000,
        fallbackText: '预设天气播报文案',
      }
    );
    assert.equal(text, '预设天气播报文案');
  }

  assert.equal(readJsonl(codexSpawnLog).length, 1, 'Expected exactly 1 codex spawn across 3 callAiCopy calls');
  assert.equal(isBrainQuotaBlocked('codex', sb.botDir, baseNow + 5000), true);
  const schedStateAfterCodex = readStateAt('agent_scheduler', sb.botDir);
  assert.equal(Number(schedStateAfterCodex?.fail_streak) || 0, 0, 'Quota hit must not increment agent_scheduler fail_streak');

  // 2) agy primary brain mid-call quota hit: Call 1 degrades gracefully, Call 2 takes 0-spawn fast path
  fs.writeFileSync(
    path.join(sb.botDir, 'config.json'),
    JSON.stringify({
      user_nickname: '主人',
      bot_name: '小助理',
      default_brain: 'agy',
      allowed_brains: ['agy', 'codex'],
    }),
    'utf8'
  );
  for (let callNum = 1; callNum <= 2; callNum++) {
    const text = await callAiCopy('请写一条喝水提醒', {
      botRoot: sb.botDir,
      env,
      now: baseNow + 10_000 + callNum * 1000,
      fallbackText: '预设喝水提醒文案',
    });
    assert.equal(text, '预设喝水提醒文案');
  }
  assert.equal(readJsonl(agySpawnLog).length, 1, 'Expected exactly 1 agy spawn across 2 callAiCopy calls');
  assert.equal(isBrainQuotaBlocked('agy', sb.botDir, baseNow + 15_000), true);
  assert.equal(Number(readStateAt('agent_scheduler', sb.botDir)?.fail_streak) || 0, 0);
});
