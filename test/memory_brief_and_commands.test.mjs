import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildTurnPrompts,
  executeBrainTurn,
  resolveTurnBrain,
} from '../core/brains/index.js';
import { writeBotNames } from '../core/manager.js';
import { writeJsonForBot } from '../core/memory_history.js';
import { checkCodexIdle, handleSystemCommandTurn } from '../core/routine/commands.js';
import { newReplyTagsFile, readStateAt, writeStateAt } from '../core/routine/delivery.js';
import { isInstantMessage, pickBatch } from '../core/routine/merger.js';
import { parseProposalCommand } from '../core/routine/proposals.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

test('non-admin normal chat ending in 提案 passes through to LLM while real proposal commands deny and never burst-merge', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-proposal-cmd-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const botsDir = path.join(tmpDir, 'bots');
  const adminBotDir = path.join(botsDir, 'admin-bot');
  const familyBotDir = path.join(botsDir, 'family-bot');
  fs.mkdirSync(path.join(adminBotDir, 'data', 'inbox', 'pending'), { recursive: true });
  fs.mkdirSync(path.join(familyBotDir, 'data', 'inbox', 'pending'), { recursive: true });

  fs.writeFileSync(
    path.join(adminBotDir, 'config.json'),
    JSON.stringify({
      role: 'admin',
      bot_name: '主助手',
      user_nickname: '主人',
      authorized_user_id: 'u_admin',
    }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(familyBotDir, 'config.json'),
    JSON.stringify({
      role: 'user',
      bot_name: '家庭助手',
      user_nickname: '家庭成员',
      authorized_user_id: 'u_mom',
    }, null, 2),
    'utf8'
  );

  const normalUserMessages = [
    '帮我写一份项目合作提案',
    '润色一下今天开会的提案',
    '同意客户的提案 1',
    '驳回供应商的提案 2',
  ];
  for (const msg of normalUserMessages) {
    assert.ok(parseProposalCommand(msg)?.botHint, `expected syntactic botHint parse for "${msg}"`);
    const logs = [];
    const intercepted = await handleSystemCommandTurn({
      task: { from_user_id: 'u_mom', message_text: msg, context_token: '' },
      config: { bot_name: '家庭助手', user_nickname: '家庭成员' },
      rawConfig: { role: 'user', bot_name: '家庭助手' },
      botRoot: familyBotDir,
      appendLog: (l) => logs.push(l),
    });
    assert.equal(intercepted, false, `normal user chat "${msg}" must not be intercepted`);
    assert.deepEqual(logs, []);
  }

  const deniedUserCommands = [
    '提案',
    '批准提案 1',
    '驳回提案 2',
    '家庭助手提案',
    '批准家庭助手提案 1',
    'family-bot提案',
    '主助手提案',
    '批准主助手提案 1',
    'admin-bot提案',
  ];
  for (const cmd of deniedUserCommands) {
    const logs = [];
    const intercepted = await handleSystemCommandTurn({
      task: { from_user_id: 'u_mom', message_text: cmd, context_token: '' },
      config: { bot_name: '家庭助手', user_nickname: '家庭成员' },
      rawConfig: { role: 'user', bot_name: '家庭助手' },
      botRoot: familyBotDir,
      appendLog: (l) => logs.push(l),
    });
    assert.equal(intercepted, true, `real proposal command "${cmd}" on user bot must be intercepted`);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /仅限管理员实例操作/);
  }

  const adminNormalChat = await handleSystemCommandTurn({
    task: { from_user_id: 'u_admin', message_text: '帮我写一份项目合作提案', context_token: '' },
    config: { bot_name: '主助手', user_nickname: '主人' },
    rawConfig: { role: 'admin', bot_name: '主助手' },
    botRoot: adminBotDir,
  });
  assert.equal(adminNormalChat, false);

  const adminTargetLogs = [];
  const adminCrossBotList = await handleSystemCommandTurn({
    task: { from_user_id: 'u_admin', message_text: '家庭助手提案', context_token: '' },
    config: { bot_name: '主助手', user_nickname: '主人' },
    rawConfig: { role: 'admin', bot_name: '主助手' },
    botRoot: adminBotDir,
    appendLog: (l) => adminTargetLogs.push(l),
  });
  assert.equal(adminCrossBotList, true);
  assert.equal(adminTargetLogs.length, 1);

  assert.equal(isInstantMessage('提案', { botRoot: adminBotDir }), true);
  assert.equal(isInstantMessage('批准提案 1', { botRoot: adminBotDir }), true);
  assert.equal(isInstantMessage('驳回提案 2', { botRoot: adminBotDir }), true);
  assert.equal(isInstantMessage('批准家庭助手提案 1', { botRoot: adminBotDir }), true);

  const pendingDir = path.join(adminBotDir, 'data', 'inbox', 'pending');
  const msg1File = '0001-msg1.json';
  const msg2File = '0002-msg2.json';
  const msg3File = '0003-msg3.json';
  fs.writeFileSync(
    path.join(pendingDir, msg1File),
    JSON.stringify({ message_id: 'msg1', from_user_id: 'u_admin', message_text: '批准提案 1', context_token: 'tok1' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(pendingDir, msg2File),
    JSON.stringify({ message_id: 'msg2', from_user_id: 'u_admin', message_text: '驳回提案 2', context_token: 'tok2' }),
    'utf8'
  );

  const batch = pickBatch([msg1File, msg2File], { botRoot: adminBotDir });
  assert.deepEqual(batch.files, [msg1File]);
  assert.equal(batch.waitMs, 0);

  const chatFirstFile = '0000-chat.json';
  fs.writeFileSync(
    path.join(pendingDir, chatFirstFile),
    JSON.stringify({ message_id: 'msg0', from_user_id: 'u_admin', message_text: '顺便聊一句日常', context_token: 'tok0' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(pendingDir, msg3File),
    JSON.stringify({ message_id: 'msg3', from_user_id: 'u_admin', message_text: '批准提案 1', context_token: 'tok3' }),
    'utf8'
  );
  const mixedBatch = pickBatch([chatFirstFile, msg3File], { botRoot: adminBotDir });
  assert.deepEqual(mixedBatch.files, [chatFirstFile]);
});

test('brief digest protects invisible folded items from undo and delayed morning ack never clobbers newer shown_by list', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-brief-ack-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const botsDir = path.join(tmpDir, 'bots');
  const historyDir = path.join(tmpDir, 'history');
  const alertPath = path.join(tmpDir, 'alert.json');
  const driverPath = path.join(tmpDir, 'driver.mjs');

  const adminBot = path.join(botsDir, 'admin-bot');
  const familyBot = path.join(botsDir, 'family-bot');
  fs.mkdirSync(path.join(adminBot, 'data', 'memory', 'topics'), { recursive: true });
  fs.mkdirSync(path.join(familyBot, 'data', 'memory', 'topics'), { recursive: true });

  fs.writeFileSync(alertPath, JSON.stringify({ owner_bot: 'admin-bot' }), 'utf8');
  fs.writeFileSync(path.join(adminBot, 'config.json'), JSON.stringify({ bot_name: '主助手', digest_style: 'brief' }), 'utf8');
  fs.writeFileSync(path.join(familyBot, 'config.json'), JSON.stringify({ bot_name: '家庭助手', digest_style: 'brief' }), 'utf8');

  fs.writeFileSync(path.join(adminBot, 'MEMORY.md'), '# 核心\n- 初始核心记忆\n', 'utf8');
  fs.writeFileSync(path.join(adminBot, 'topics.json'), JSON.stringify({ topics: [{ name: '工作', file: 'work.md', keywords: ['周报'] }] }), 'utf8');
  fs.writeFileSync(path.join(adminBot, 'data', 'memory', 'topics', 'work.md'), '# 工作\n- 初始工作记录\n', 'utf8');

  fs.writeFileSync(path.join(familyBot, 'MEMORY.md'), '# 核心\n- 家庭助手初始记忆\n', 'utf8');
  fs.writeFileSync(path.join(familyBot, 'topics.json'), JSON.stringify({ topics: [{ name: '生活', file: 'life.md', keywords: ['买菜'] }] }), 'utf8');
  fs.writeFileSync(path.join(familyBot, 'data', 'memory', 'topics', 'life.md'), '# 生活\n- 家庭助手初始生活记录\n', 'utf8');

  const historyUrl = new URL('../core/memory_history.js', import.meta.url).href;
  fs.writeFileSync(
    driverPath,
    `import fs from 'node:fs';
import path from 'node:path';
import {
  buildDigest,
  snapshotAll,
  syncBotDigests,
  showChanges,
  undoItems,
} from ${JSON.stringify(historyUrl)};

const botsDir = ${JSON.stringify(botsDir)};
const adminBot = ${JSON.stringify(adminBot)};
const familyBot = ${JSON.stringify(familyBot)};

snapshotAll({ botsDir, force: true });
syncBotDigests({ botsDir, includeOwner: true });

fs.appendFileSync(path.join(familyBot, 'data', 'memory', 'topics', 'life.md'), '- 周末买排骨煲汤\\n- 周日买水果\\n', 'utf8');
snapshotAll({ botsDir, force: true });
const familyDigestZeroHigh = buildDigest({ botsDir, bot: 'family-bot' });
const familyBriefZeroShown = showChanges({ botsDir, bot: 'family-bot', viewer: 'family-bot', full: false });
const familyUndoHiddenAll = undoItems('all', { botsDir, viewer: 'family-bot', scope: 'all' });
const familyLifeAfterBriefUndo = fs.readFileSync(path.join(familyBot, 'data', 'memory', 'topics', 'life.md'), 'utf8');

fs.appendFileSync(path.join(familyBot, 'MEMORY.md'), '- 📌 汤里不要放味精\\n', 'utf8');
snapshotAll({ botsDir, force: true });
const familyBriefOneHigh = showChanges({ botsDir, bot: 'family-bot', viewer: 'family-bot', full: false });
const familyUndoMissing2 = undoItems([2], { botsDir, viewer: 'family-bot', scope: 'all' });
const familyUndoVisibleAll = undoItems('all', { botsDir, viewer: 'family-bot', scope: 'all' });
const familyMemAfterVisibleUndo = fs.readFileSync(path.join(familyBot, 'MEMORY.md'), 'utf8');
const familyLifeStillIntact = fs.readFileSync(path.join(familyBot, 'data', 'memory', 'topics', 'life.md'), 'utf8');

const familyFullShown = showChanges({ botsDir, bot: 'family-bot', viewer: 'family-bot', full: true });
const familyFullUndo1 = undoItems([1], { botsDir, viewer: 'family-bot', scope: 'memory' });
const familyLifeAfterFullUndo1 = fs.readFileSync(path.join(familyBot, 'data', 'memory', 'topics', 'life.md'), 'utf8');

fs.appendFileSync(path.join(adminBot, 'data', 'memory', 'topics', 'work.md'), '- 周报备忘：周五下午三点提交\\n', 'utf8');
fs.mkdirSync(path.join(adminBot, '.agents', 'rules'), { recursive: true });
fs.writeFileSync(path.join(adminBot, '.agents', 'rules', 'admin-rule.md'), '# 主助手规矩\\n- 先给结论\\n', 'utf8');

fs.mkdirSync(path.join(familyBot, '.agents', 'rules'), { recursive: true });
fs.writeFileSync(path.join(familyBot, '.agents', 'rules', 'family-rule.md'), '# 家庭助手专属规矩\\n- 温和提醒\\n', 'utf8');

snapshotAll({ botsDir, force: true });
syncBotDigests({ botsDir, includeOwner: true });
const pendingDigest = JSON.parse(fs.readFileSync(path.join(adminBot, 'data', 'state', 'memory_digest.json'), 'utf8'));

const t0 = Date.now() - 30_000;
fs.writeFileSync(
  path.join(adminBot, 'data', 'state', 'memory_digest_ack.json'),
  JSON.stringify({ id: pendingDigest.id, delivered_at: t0 }),
  'utf8'
);

const familyChangesShownToAdmin = showChanges({ botsDir, bot: 'family-bot', viewer: 'admin-bot', full: false });
syncBotDigests({ botsDir, includeOwner: true });
const crossBotUndo1Reply = undoItems([1], { botsDir, viewer: 'admin-bot', scope: 'memory' });

fs.writeFileSync(path.join(adminBot, '.agents', 'rules', 'second-rule.md'), '# 第二条规矩\\n- 简洁明了\\n', 'utf8');
snapshotAll({ botsDir, force: true });
syncBotDigests({ botsDir, includeOwner: true });
const pendingDigest2 = JSON.parse(fs.readFileSync(path.join(adminBot, 'data', 'state', 'memory_digest.json'), 'utf8'));
await new Promise((r) => setTimeout(r, 15));
showChanges({ botsDir, bot: 'family-bot', viewer: 'admin-bot', full: true });
fs.writeFileSync(
  path.join(adminBot, 'data', 'state', 'memory_digest_ack.json'),
  JSON.stringify({ id: pendingDigest2.id }),
  'utf8'
);
syncBotDigests({ botsDir, includeOwner: true });
const undoAfterZeroAck = undoItems([1], { botsDir, viewer: 'admin-bot', scope: 'memory' });

console.log(JSON.stringify({
  familyDigestZeroHighCount: familyDigestZeroHigh.items.length,
  familyBriefZeroShown,
  familyUndoHiddenAll,
  familyLifeHasRibsAfterBriefUndo: familyLifeAfterBriefUndo.includes('周末买排骨煲汤'),
  familyLifeHasFruitAfterBriefUndo: familyLifeAfterBriefUndo.includes('周日买水果'),
  familyBriefOneHigh,
  familyUndoMissing2,
  familyUndoVisibleAll,
  familyMemRemovedMsg: !familyMemAfterVisibleUndo.includes('汤里不要放味精'),
  familyLifeStillHasBoth: familyLifeStillIntact.includes('周末买排骨煲汤') && familyLifeStillIntact.includes('周日买水果'),
  familyFullShown,
  familyFullUndo1,
  familyLifeAfterFullUndo1HasOnlyFruit: !familyLifeAfterFullUndo1.includes('周末买排骨煲汤') && familyLifeAfterFullUndo1.includes('周日买水果'),
  familyChangesShownToAdmin,
  crossBotUndo1Reply,
  familyRuleDeleted: !fs.existsSync(path.join(familyBot, '.agents', 'rules', 'family-rule.md')),
  adminOwnRuleIntact: fs.existsSync(path.join(adminBot, '.agents', 'rules', 'admin-rule.md')),
  secondAdminRuleIntact: fs.existsSync(path.join(adminBot, '.agents', 'rules', 'second-rule.md')),
  undoAfterZeroAck,
}, null, 2));
`,
    'utf8'
  );

  const out = JSON.parse(
    execFileSync(process.execPath, [driverPath], {
      env: {
        ...process.env,
        CLAWBOT_MEMORY_HISTORY_DIR: historyDir,
        CLAWBOT_BOTS_DIR: botsDir,
        CLAWBOT_ALERT_CONFIG: alertPath,
      },
      encoding: 'utf8',
    })
  );

  assert.equal(out.familyDigestZeroHighCount, 0);
  assert.match(out.familyBriefZeroShown, /共静默归档了 2 条日常资料与专题记录/);
  assert.match(out.familyUndoHiddenAll, /现在没有可以撤销的清单/);
  assert.equal(out.familyLifeHasRibsAfterBriefUndo, true);
  assert.equal(out.familyLifeHasFruitAfterBriefUndo, true);

  assert.match(out.familyBriefOneHigh, /重点 1 项 \/ 共 3 条/);
  assert.match(out.familyUndoMissing2, /清单里没有第 2 条（这份清单一共 1 条）/);
  assert.match(out.familyUndoVisibleAll, /已撤销第 1 条/);
  assert.equal(out.familyMemRemovedMsg, true);
  assert.equal(out.familyLifeStillHasBoth, true);

  assert.match(out.familyFullShown, /共 2 条/);
  assert.match(out.familyFullUndo1, /已撤销第 1 条/);
  assert.equal(out.familyLifeAfterFullUndo1HasOnlyFruit, true);

  assert.match(out.familyChangesShownToAdmin, /家庭助手专属规矩/);
  assert.match(out.crossBotUndo1Reply, /家庭助手的规矩「家庭助手专属规矩」/);
  assert.equal(out.familyRuleDeleted, true);
  assert.equal(out.adminOwnRuleIntact, true);
  assert.equal(out.secondAdminRuleIntact, true);
});

test('writeJsonForBot chowns newly created missing subdirectories and target file to botRoot/data owner and blocks symlinks', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-writejson-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const botRoot = path.join(tmpDir, 'sandbox-bot');
  const dataDir = path.join(botRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const realStatSync = fs.statSync.bind(fs);
  const chownCalls = [];
  const statMock = t.mock.method(fs, 'statSync', (p, ...rest) => {
    const st = realStatSync(p, ...rest);
    if (path.resolve(String(p)) === path.resolve(dataDir)) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 989, gid: 989 });
    }
    if (path.resolve(String(p)) === path.resolve(botRoot)) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 0, gid: 0 });
    }
    return st;
  });
  const chownMock = t.mock.method(fs, 'chownSync', (targetPath, uid, gid) => {
    chownCalls.push({ path: path.resolve(String(targetPath)), uid, gid });
    const eperm = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    throw eperm;
  });

  const targetFile = path.join(botRoot, 'data', 'alerts', 'nested', 'manager-alert.json');
  writeJsonForBot(botRoot, targetFile, { kind: 'test_alert', ok: true });

  statMock.mock.restore();
  chownMock.mock.restore();

  assert.equal(fs.existsSync(targetFile), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(targetFile, 'utf8')), { kind: 'test_alert', ok: true });
  assert.equal(fs.statSync(targetFile).mode & 0o777, 0o600);

  assert.equal(chownCalls.length, 3);
  assert.deepEqual(
    chownCalls.slice(0, 2),
    [
      { path: path.resolve(botRoot, 'data', 'alerts'), uid: 989, gid: 989 },
      { path: path.resolve(botRoot, 'data', 'alerts', 'nested'), uid: 989, gid: 989 },
    ]
  );
  assert.equal(chownCalls[2].uid, 989);
  assert.equal(chownCalls[2].gid, 989);
  assert.match(path.basename(chownCalls[2].path), /^manager-alert\.json\.\d+\.\d+\.tmp$/);

  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(dataDir, 'escape-link'));
  assert.throws(
    () => writeJsonForBot(botRoot, path.join(dataDir, 'escape-link', 'pwn.json'), { bad: true }),
    /软链接/
  );
});

test('managed admin bot without explicit digest_style or alert owner_bot gets manager_bots.json and handles memory and cross-bot proposal commands', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-managed-owner-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const botsDir = path.join(tmpDir, 'bots');
  const ownerBot = path.join(botsDir, 'admin-bot');
  const familyBot = path.join(botsDir, 'family-bot');
  fs.mkdirSync(path.join(ownerBot, 'data', 'requests'), { recursive: true });
  fs.mkdirSync(path.join(familyBot, 'data', 'requests'), { recursive: true });

  const ownerRawCfg = {
    role: 'user',
    is_owner: true,
    bot_name: '主助手',
    user_nickname: '主人',
    authorized_user_id: 'u_owner',
  };
  const familyRawCfg = {
    role: 'user',
    bot_name: '家庭助手',
    user_nickname: '家庭成员',
    authorized_user_id: 'u_family',
  };
  fs.writeFileSync(path.join(ownerBot, 'config.json'), JSON.stringify(ownerRawCfg, null, 2), 'utf8');
  fs.writeFileSync(path.join(familyBot, 'config.json'), JSON.stringify(familyRawCfg, null, 2), 'utf8');

  writeBotNames([ownerBot, familyBot], null);

  const ownerBotsFile = path.join(ownerBot, 'data', 'state', 'manager_bots.json');
  const familyBotsFile = path.join(familyBot, 'data', 'state', 'manager_bots.json');
  assert.equal(fs.existsSync(ownerBotsFile), true);
  assert.equal(fs.existsSync(familyBotsFile), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(ownerBotsFile, 'utf8')), [
    { bot: 'family-bot', name: '家庭助手' },
  ]);

  const adminCommands = [
    '记忆改动',
    '全部改动',
    '家庭助手改动',
    '家庭助手全部改动',
    '撤销 1',
    '批准家庭助手提案 1',
  ];
  for (const cmdText of adminCommands) {
    const handled = await handleSystemCommandTurn({
      task: { from_user_id: 'u_owner', message_text: cmdText, context_token: '' },
      config: ownerRawCfg,
      rawConfig: ownerRawCfg,
      botRoot: ownerBot,
      memoryReview: false,
      managed: true,
    });
    assert.equal(handled, true, `managed admin command "${cmdText}" should be handled`);
  }

  const queuedFiles = fs.readdirSync(path.join(ownerBot, 'data', 'requests')).sort();
  assert.equal(queuedFiles.length, adminCommands.length);
  const queuedPayloads = queuedFiles.map((f) =>
    JSON.parse(fs.readFileSync(path.join(ownerBot, 'data', 'requests', f), 'utf8'))
  );
  assert.equal(queuedPayloads.some((p) => p.type === 'show' && p.bot === 'family-bot' && p.full === true), true);
  assert.equal(queuedPayloads.some((p) => p.type === 'proposal' && p.action === 'approve' && p.bot === 'family-bot' && p.index === 1), true);

  const plainUserHandled = await handleSystemCommandTurn({
    task: { from_user_id: 'u_family', message_text: '记忆改动', context_token: '' },
    config: familyRawCfg,
    rawConfig: familyRawCfg,
    botRoot: familyBot,
    memoryReview: false,
    managed: true,
  });
  assert.equal(plainUserHandled, false);
});

test('checkCodexIdle never clobbers codex mode during quota failover cooldown and grants full idle window after quota resets', async (t) => {
  const sb = createSandboxEnv({ botName: 'admin-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  const botDir = sb.botDir;
  fs.mkdirSync(path.join(botDir, 'data', 'state'), { recursive: true });

  const rawConfig = {
    default_brain: 'agy',
    allowed_brains: ['agy', 'codex'],
    codex_idle_minutes: 30,
  };
  fs.writeFileSync(
    path.join(botDir, 'config.json'),
    JSON.stringify({
      ...rawConfig,
      bot_name: '小助理',
      user_nickname: '主人',
      authorized_user_id: 'user_1',
      bot_token: '',
    }),
    'utf8'
  );

  const codexModeFile = path.join(sb.tmpDir, 'codex_mode.txt');
  fs.writeFileSync(codexModeFile, 'quota_2h', 'utf8');

  sb.createFakeBinary(
    'codex',
    `import fs from 'node:fs';
const mode = fs.readFileSync(${JSON.stringify(codexModeFile)}, 'utf8').trim();
fs.readFileSync(0, 'utf8');
if (mode === 'quota_2h') {
  process.stderr.write('429 Too Many Requests: usage limit reached. Resets in 2h\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-recovered' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex recovered reply' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }) + '\\n');
`
  );

  sb.createFakeBinary(
    'agy',
    `import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: { status: 'OK', conversation_id: 'agy-backup-conv', response: 'Antigravity backup reply', usage: { input_tokens: 40, output_tokens: 10 } }
}) + '\\n');
`
  );

  const env = sb.env({
    CLAWBOT_CODEX_HOME: path.join(sb.tmpDir, '.codex'),
  });

  const t0 = Date.now() - 35 * 60_000;
  writeStateAt('brain', { mode: 'codex', changed_at: t0, last_used_at: t0 }, botDir);

  const prompts = buildTurnPrompts({
    brainId: 'codex',
    currentConvId: null,
    messageText: '帮我分析这段日志',
    botRoot: botDir,
  });

  const turn1 = await executeBrainTurn({
    brainId: 'codex',
    fullMessage: prompts.fullMessage,
    currentConvId: null,
    freshMessage: prompts.freshMessage,
    replyTagsFile: newReplyTagsFile(botDir),
    useMainConversation: true,
    promptHead: prompts.promptHead,
    promptTail: prompts.promptTail,
    freshRecent: prompts.freshRecent,
    botRoot: botDir,
    rawConfig,
    env,
    now: t0,
  });
  assert.match(turn1.notice || '', /Codex 额度冷却中，已自动切至 Antigravity 处理/);

  await executeBrainTurn({
    brainId: 'codex',
    fullMessage: prompts.fullMessage,
    currentConvId: null,
    freshMessage: prompts.freshMessage,
    replyTagsFile: newReplyTagsFile(botDir),
    useMainConversation: true,
    promptHead: prompts.promptHead,
    promptTail: prompts.promptTail,
    freshRecent: prompts.freshRecent,
    botRoot: botDir,
    rawConfig,
    env,
    now: t0 + 20 * 60_000,
  });

  const logs = [];
  const idleDuringCooldown = await checkCodexIdle({
    botRoot: botDir,
    codexBusy: 0,
    hasInFlight: false,
    appendLog: (line) => logs.push(line),
  });
  assert.equal(idleDuringCooldown, false);
  assert.deepEqual(logs, []);
  assert.equal(readStateAt('brain', botDir).mode, 'codex');

  fs.writeFileSync(codexModeFile, 'healthy', 'utf8');
  writeStateAt('codex_quota', { hit_at: Date.now() - 121 * 60_000, resets_at: Date.now() - 60_000 }, botDir);

  const idleRightAfterReset = await checkCodexIdle({
    botRoot: botDir,
    codexBusy: 0,
    hasInFlight: false,
    appendLog: (line) => logs.push(line),
  });
  assert.equal(idleRightAfterReset, false);
  assert.deepEqual(logs, []);
  assert.equal(readStateAt('brain', botDir).mode, 'codex');

  const nextTurnBrain = resolveTurnBrain({
    messageText: '额度恢复后继续分析',
    rawConfig,
    brainState: readStateAt('brain', botDir),
  });
  assert.equal(nextTurnBrain.brainId, 'codex');

  writeStateAt(
    'brain',
    { mode: 'codex', changed_at: Date.now() - 160 * 60_000, last_used_at: Date.now() - 160 * 60_000 },
    botDir
  );
  writeStateAt('codex_quota', { hit_at: Date.now() - 151 * 60_000, resets_at: Date.now() - 31 * 60_000 }, botDir);

  const idleAfterFullPostResetWindow = await checkCodexIdle({
    botRoot: botDir,
    codexBusy: 0,
    hasInFlight: false,
    appendLog: (line) => logs.push(line),
  });
  assert.equal(idleAfterFullPostResetWindow, true);
  assert.equal(logs.length, 1);
  assert.equal(readStateAt('brain', botDir).mode, 'agy');
});
