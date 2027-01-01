const keepNoProxy = (v) => [...new Set(['127.0.0.1', 'localhost', ...String(v || '').split(',').map((x) => x.trim()).filter(Boolean)])].join(',');
process.env.NO_PROXY = keepNoProxy(process.env.NO_PROXY);
process.env.no_proxy = keepNoProxy(process.env.no_proxy);

import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { sendWechatReply, sendWechatTyping, loadConfig, loadRuntimeState, saveRuntimeState, describeText } from './wechat_reply.js';
import { enqueueInbox, listPending, finishInbox, retryOrFailInbox, requeueProcessing, messageIdFromFileName } from './inbox.js';
import { RESET_MARKER } from './memory_config.js';
import { memoryMode, useStandaloneHistory, parseMemoryCommand } from './memory_history.js';
import { raiseAlert } from './alert.js';
import { cleanupOldSessions, referencedIds, describeCleanup } from './session_cleanup.js';
import { menuPick } from './brain_menu.js';
import { RESET_COMMAND, isQuickStatusMessage, pickBatch, mergeTasks, waitForBatch, claimBatchFiles, rememberMessageHandled } from './routine/merger.js';
import {
  PushRateLimiter, newReplyTagsFile, cleanOldReplyTags,
  createDeliverer, deliverFastTurnResult, runBackgroundTurnDelivery,
} from './routine/delivery.js';
import { createChatLogger, syncBotRuleTriggersOnDisk } from './routine/memory_loader.js';
import { recordActiveRuleHits } from './routine/proposals.js';
import {
  BRAIN_LABELS, readRawBotConfig, isBrainAllowed, parseBrainCommand, formatTurnErrorReply,
  brainCommandReply, checkCodexIdle, handleCredentialTurn, handleSystemCommandTurn,
} from './routine/commands.js';
import {
  getBrainAdapter, resetAllBrainConversations, resolveTurnBrain, totalActiveBrains, selectTurnConversation,
  saveTurnConversation, buildTurnPrompts, executeBrainTurn,
} from './brains/index.js';
import { getCodexHome } from './brains/codex.js';
import {
  collectPostTurnEvents,
  diffNewlyUndoneItems,
  extractPreloadedTopicsFromPrompt,
  findLastBotReplyAt,
  flushPendingTelemetry,
  recordSlowTask90s,
  recordUndoFeedback,
  schedulePostTurnTelemetry,
  snapshotReviewUndoneItems,
} from './telemetry.js';

export { flushPendingTelemetry };

const botRoot = process.cwd();
try {
  syncBotRuleTriggersOnDisk(botRoot);
} catch {}
const MEMORY_MODE = memoryMode(botRoot);
if (MEMORY_MODE === 'standalone') useStandaloneHistory(botRoot);
const MEMORY_REVIEW = MEMORY_MODE === 'standalone';
const MANAGED = MEMORY_MODE === 'managed';
const REQUEST_WAIT_MS = Number(process.env.CLAWBOT_REQUEST_WAIT_MS) || 20_000;
const AGENT_TIMEOUT_MS = Number(process.env.ROUTINE_AGENT_TIMEOUT_MS) || 60 * 60_000;
const MAX_ACTIVE_AGENTS = 2;
const SOFT_TIMEOUT_MS = Number(process.env.ROUTINE_SOFT_TIMEOUT_MS) || 90000;
const TYPING_REFRESH_MS = Number(process.env.ROUTINE_TYPING_REFRESH_MS) || 20000;
const CLEANUP_AT_MINUTES = 280;

function resolvePort() {
  if (process.env.PORT) return parseInt(process.env.PORT, 10);
  const cfg = loadConfig();
  if (cfg.port) return parseInt(cfg.port, 10);
  const m = cfg.webhook_url && cfg.webhook_url.match(/:(\d+)/);
  return m ? parseInt(m[1], 10) : 18888;
}

const PORT = resolvePort();
const HOST = '127.0.0.1';
const appendLog = createChatLogger(botRoot);
const pushRateLimiter = new PushRateLimiter();
const deliverResultToWechat = createDeliverer({ botRoot, pushRateLimiter, appendLog });
cleanOldReplyTags(botRoot);

const activeBackgroundTasks = new Set();
const backgroundTasks = new Map();
const inFlightMessageIds = new Set();
let pumping = false;
let mainConversationBusy = false;
let mainConversationGeneration = 0;
let mainBusyEpoch = 0;
let lastBotReplyAt = findLastBotReplyAt(botRoot);
let sideConversation = { epoch: -1, generation: -1, id: null, brain: null, running: false };
const resetSideConversation = (epoch = -1) => {
  sideConversation = { epoch, generation: mainConversationGeneration, id: null, brain: null, running: false };
};

function countPendingManagerRequests() {
  try {
    return fs.readdirSync(path.join(botRoot, 'data', 'requests')).filter((f) => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

async function handleWechatTask(task) {
  const { from_user_id, message_text, context_token } = task;
  const config = loadConfig();
  const rawConfig = readRawBotConfig(botRoot);

  if (!config.authorized_user_id || from_user_id !== config.authorized_user_id) {
    console.warn(`[拒绝处理] 消息不是来自本实例绑定的授权用户 (${from_user_id || '未知'})，已忽略。`);
    return null;
  }

  console.log('\n================== [微信消息开始处理] ==================');
  console.log(`用户ID: ${from_user_id}`);
  console.log(`消息内容: ${describeText(message_text)}`);

  const brainCmd = parseBrainCommand(message_text);
  let menuChoice = null;
  let brainState = {};
  try {
    brainState = loadRuntimeState('brain');
    menuChoice = brainCmd ? null : menuPick(message_text, brainState);
    if (brainState.menu && !menuChoice && !/_menu$/.test(brainCmd?.kind || '')) {
      brainState = saveRuntimeState('brain', { menu: null });
    }
  } catch (e) {
    console.warn(`[菜单] 运行状态读写失败：${e.message}`);
  }

  if (await handleCredentialTurn({ task, config, botRoot, appendLog })) {
    lastBotReplyAt = Date.now();
    console.log('====================================================\n');
    return null;
  }

  appendLog(`微信接收 (${from_user_id}): ${message_text}`);

  if (RESET_COMMAND.test(message_text)) {
    mainConversationGeneration++;
    lastBotReplyAt = 0;
    resetSideConversation(mainConversationBusy ? mainBusyEpoch : -1);
    resetAllBrainConversations(botRoot);
    appendLog(RESET_MARKER);
    const resetNotice = '已开启全新对话：之前的聊天上下文已经清空。长期记忆档案仍然保留，如果要删掉某条长期记忆，直接告诉我就好。';
    if (from_user_id && context_token) await sendWechatReply(from_user_id, context_token, resetNotice, config);
    console.log('[会话已重置] 用户请求清除上下文。');
    console.log('====================================================\n');
    return null;
  }

  const parsedMemCmd = (MEMORY_REVIEW || MANAGED) ? parseMemoryCommand(message_text) : null;
  const isUndoCommand = parsedMemCmd?.type === 'undo';
  const undoBeforeMap = isUndoCommand && MEMORY_REVIEW ? snapshotReviewUndoneItems(botRoot) : null;
  const reqCountBefore = isUndoCommand && MANAGED ? countPendingManagerRequests() : 0;

  if (await handleSystemCommandTurn({
    task, config, rawConfig, botRoot,
    memoryReview: MEMORY_REVIEW, managed: MANAGED, requestWaitMs: REQUEST_WAIT_MS,
    coolingSeconds: pushRateLimiter.isCoolingDown(), backgroundTasks, appendLog,
  })) {
    if (isUndoCommand) {
      if (MEMORY_REVIEW) {
        const newlyUndone = diffNewlyUndoneItems(botRoot, undoBeforeMap);
        if (newlyUndone.length > 0) {
          schedulePostTurnTelemetry(() => recordUndoFeedback({
            botRoot,
            userMessage: message_text,
            undoneItems: newlyUndone,
          }));
        }
      } else if (MANAGED && countPendingManagerRequests() > reqCountBefore) {
        schedulePostTurnTelemetry(() => recordUndoFeedback({
          botRoot,
          userMessage: message_text,
          undoneItems: parsedMemCmd.items,
          delegatedToManager: true,
        }));
      }
    }
    lastBotReplyAt = Date.now();
    console.log('====================================================\n');
    return null;
  }

  const userNickname = config.user_nickname || '主人';
  const botName = config.bot_name || '小助理';
  const personaDesc = config.persona_description || `【${botName}】`;
  const forbiddenPrompt = config.forbidden_persona ? `严禁称呼用户为“${config.forbidden_persona}”。` : '';

  const taskKey = `${from_user_id}:${message_text.trim()}`;
  const taskLabel = `任务#${crypto.createHash('sha1').update(taskKey).digest('hex').slice(0, 8)}`;
  if (activeBackgroundTasks.has(taskKey)) {
    console.log(`[防重幂等拦截]: 任务正在后台运行中，跳过重复拉起: ${taskLabel}`);
    const dupNotice = `${userNickname}，该任务已经在后台全力运转中啦，请稍候片刻，处理完成后【${botName}】会第一时间主动发给您～`;
    if (from_user_id && context_token) {
      await sendWechatReply(from_user_id, context_token, dupNotice, config);
      await sendWechatTyping(from_user_id, context_token, 2, config);
    }
    lastBotReplyAt = Date.now();
    console.log('====================================================\n');
    return null;
  }

  if (menuChoice || (brainCmd && brainCmd.kind !== 'once')) {
    const reply = await brainCommandReply(brainCmd, menuChoice, rawConfig, { botRoot });
    appendLog(`AI回复(实时): ${reply}`);
    if (context_token) await sendWechatReply(from_user_id, context_token, reply, config);
    lastBotReplyAt = Date.now();
    console.log('====================================================\n');
    return null;
  }

  const turnBrain = resolveTurnBrain({ task, messageText: message_text, rawConfig, brainState });
  if (turnBrain.blockedReply) {
    appendLog(`AI回复(实时): ${turnBrain.blockedReply}`);
    if (context_token) await sendWechatReply(from_user_id, context_token, turnBrain.blockedReply, config);
    lastBotReplyAt = Date.now();
    console.log('====================================================\n');
    return null;
  }
  const brain = turnBrain.brainId;
  const brainLabel = BRAIN_LABELS[brain] || getBrainAdapter(brain)?.label || brain || 'Antigravity';

  if (from_user_id && context_token) await sendWechatTyping(from_user_id, context_token, 1, config);
  console.log(`[${brainLabel} 思考中...]`);

  const useMainConversation = !mainConversationBusy;
  const generation = mainConversationGeneration;
  const sideEpoch = mainBusyEpoch;
  const { currentConvId, codexState, useSide } = selectTurnConversation({
    brainId: brain, useMainConversation, sideConversation, sideEpoch, generation, botRoot,
  });

  const prompts = buildTurnPrompts({
    brainId: brain, currentConvId, codexState, messageText: message_text,
    voiceFiles: task.voice_files,
    userNickname, personaDesc, forbiddenPrompt, botRoot,
  });
  const rememberConversation = (res) => saveTurnConversation(res, {
    useMainConversation, sameGeneration: generation === mainConversationGeneration,
    currentConvId, memoryHash: prompts.memoryHash, botRoot,
  });

  activeBackgroundTasks.add(taskKey);
  const startedAt = Date.now();
  const priorBotReplyAt = lastBotReplyAt;
  const preloadedTopics = extractPreloadedTopicsFromPrompt(prompts.promptHead, botRoot);
  const turnTelemetryId = `t-${startedAt.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const replyTagsFile = newReplyTagsFile(botRoot);

  const agentPromise = executeBrainTurn({
    brainId: brain, fullMessage: prompts.fullMessage, currentConvId,
    freshMessage: prompts.freshMessage, replyTagsFile, useMainConversation,
    promptHead: prompts.promptHead, promptTail: prompts.promptTail,
    freshRecent: prompts.freshRecent, botRoot, rawConfig,
  });
  if (useSide) {
    const releaseSide = (res) => {
      if (sideConversation.epoch !== sideEpoch || sideConversation.generation !== generation) return;
      sideConversation.running = false;
      const resAdapter = getBrainAdapter(res?.brain);
      if (res?.conversationId && res.brain !== 'codex' && !resAdapter?.stateless) {
        sideConversation.id = res.conversationId;
        sideConversation.brain = res.brain;
      }
    };
    agentPromise.then(releaseSide, () => releaseSide(null));
  }

  let softTimer = null;
  const softTimeoutPromise = new Promise((resolve) => {
    softTimer = setTimeout(() => resolve({ isSlowTask: true }), SOFT_TIMEOUT_MS);
  });

  let typingInFlight = Promise.resolve();
  const typingTimer = from_user_id && context_token
    ? setInterval(() => { typingInFlight = sendWechatTyping(from_user_id, context_token, 1, config, { quiet: true }); }, TYPING_REFRESH_MS)
    : null;

  const raceResult = await Promise.race([
    agentPromise.then((res) => ({ isSlowTask: false, res })).catch((err) => ({ isSlowTask: false, err })),
    softTimeoutPromise,
  ]);
  if (typingTimer) clearInterval(typingTimer);
  await typingInFlight;

  if (!raceResult.isSlowTask) {
    clearTimeout(softTimer);
    activeBackgroundTasks.delete(taskKey);
    await deliverFastTurnResult({
      raceResult,
      brainLabel,
      fromUserId: from_user_id,
      contextToken: context_token,
      messageText: message_text,
      config,
      deliver: deliverResultToWechat,
      rememberConversation,
      formatSyncError: (err) => formatTurnErrorReply(err, { botName, userNickname, rawConfig, timeoutMs: AGENT_TIMEOUT_MS, isBackground: false }),
    });
    lastBotReplyAt = Date.now();
    const turnRes = raceResult.res || null;
    schedulePostTurnTelemetry(async () => {
      const collected = await collectPostTurnEvents({
        botRoot,
        brainId: turnRes?.brain || brain,
        requestedBrainId: brain,
        conversationId: turnRes?.conversationId || currentConvId,
        turnStartedAt: startedAt,
        priorBotReplyAt,
        preloadedTopics,
        userMessage: message_text,
        turnResult: turnRes,
        turnId: turnTelemetryId,
      });
      recordActiveRuleHits(botRoot, {
        userMessage: message_text,
        replyText: turnRes?.reply || '',
        events: collected?.events || [],
      });
      return collected;
    });
    console.log('====================================================\n');
    return null;
  }

  console.log(`⏳ [任务处理中 (>${SOFT_TIMEOUT_MS / 1000}s)，转入后台异步托管]: ${taskLabel}`);
  if (useMainConversation) {
    mainConversationBusy = true;
    mainBusyEpoch++;
    resetSideConversation(mainBusyEpoch);
  }
  backgroundTasks.set(taskKey, startedAt);

  let slowAgentResult = null;
  agentPromise.then((res) => { slowAgentResult = res; }, () => {});

  const handoff = await runBackgroundTurnDelivery({
    agentPromise,
    fromUserId: from_user_id,
    contextToken: context_token,
    messageText: message_text,
    userNickname,
    botName,
    taskLabel,
    startedAt,
    replyTagsFile,
    config,
    pushRateLimiter,
    appendLog,
    deliver: deliverResultToWechat,
    rememberConversation,
    formatBackgroundError: (execErr) =>
      formatTurnErrorReply(execErr, { botName, userNickname, rawConfig: readRawBotConfig(botRoot), timeoutMs: AGENT_TIMEOUT_MS, isBackground: true }),
    onSettled: () => {
      activeBackgroundTasks.delete(taskKey);
      backgroundTasks.delete(taskKey);
      if (useMainConversation) {
        mainConversationBusy = false;
        resetSideConversation(-1);
      }
      lastBotReplyAt = Date.now();
      schedulePostTurnTelemetry(async () => {
        const collected = await collectPostTurnEvents({
          botRoot,
          brainId: slowAgentResult?.brain || brain,
          requestedBrainId: brain,
          conversationId: slowAgentResult?.conversationId || currentConvId,
          turnStartedAt: startedAt,
          priorBotReplyAt,
          skipUserCorrection: true,
          preloadedTopics,
          userMessage: message_text,
          turnResult: slowAgentResult,
          turnId: turnTelemetryId,
        });
        recordActiveRuleHits(botRoot, {
          userMessage: message_text,
          replyText: slowAgentResult?.reply || '',
          events: collected?.events || [],
        });
        return collected;
      });
    },
  });
  schedulePostTurnTelemetry(async () => {
    recordSlowTask90s({
      botRoot,
      userMessage: message_text,
      brain,
      turnId: turnTelemetryId,
      softTimeoutMs: SOFT_TIMEOUT_MS,
      taskLabel,
    });
    await collectPostTurnEvents({
      botRoot,
      brainId: brain,
      requestedBrainId: null,
      conversationId: null,
      turnStartedAt: startedAt,
      priorBotReplyAt,
      preloadedTopics,
      userMessage: message_text,
      turnResult: null,
      turnId: turnTelemetryId,
    });
  });
  console.log('====================================================\n');
  return handoff;
}

async function pumpInbox() {
  if (pumping) return;
  pumping = true;
  const skipped = new Set();
  try {
    for (;;) {
      const pending = listPending().filter((f) => !skipped.has(f) && !inFlightMessageIds.has(messageIdFromFileName(f)));
      if (!pending.length) break;
      const statusCtx = { botRoot, hasBackground: backgroundTasks.size > 0, coolingSeconds: pushRateLimiter.isCoolingDown() };
      let files;
      if (totalActiveBrains() < MAX_ACTIVE_AGENTS) {
        const batch = pickBatch(pending, statusCtx);
        if (batch.waitMs > 0) {
          waitForBatch(batch, () => pumpInbox().catch((e) => console.error('[收件箱处理异常]:', e)));
          break;
        }
        files = batch.files;
      } else {
        const quick = pending.find((f) => isQuickStatusMessage(f, statusCtx));
        if (!quick) break;
        files = [quick];
      }

      const claimed = claimBatchFiles(files, skipped);
      if (!claimed.length) continue;

      for (const c of claimed) inFlightMessageIds.add(c.messageId);
      const complete = () => {
        for (const c of claimed) {
          rememberMessageHandled(c.messageId);
          finishInbox(c.claimedPath);
          inFlightMessageIds.delete(c.messageId);
        }
      };
      let task = claimed[0].task;
      if (claimed.length > 1) {
        let nickname = '主人';
        try { nickname = loadConfig().user_nickname || '主人'; } catch {}
        task = mergeTasks(claimed.map((c) => c.task), nickname);
        console.log(`[合并消息] ${claimed.length} 条连着发的消息合成一条处理`);
      }
      try {
        const result = await handleWechatTask(task);
        if (result?.background) {
          result.background.finally(() => {
            complete();
            pumpInbox().catch((e) => console.error('[收件箱处理异常]:', e));
          });
        } else {
          complete();
        }
      } catch (err) {
        for (const c of claimed) {
          inFlightMessageIds.delete(c.messageId);
          const outcome = retryOrFailInbox(c.claimedPath, c.task);
          console.error(`[收件箱] 处理消息 ${c.messageId} 出错（${outcome === 'retry' ? '稍后重试' : '已移到 failed/'}）:`, err.message);
          if (outcome === 'failed') raiseAlert('message_failed', `一条消息处理 3 次都失败，已移到 failed/（${c.messageId}）：${err.message}`);
        }
      }
    }
  } finally {
    pumping = false;
  }
}

function runSessionCleanup() {
  let config = {};
  let rawConfig = {};
  try {
    config = loadConfig();
    rawConfig = readRawBotConfig(botRoot);
  } catch {}
  const r = cleanupOldSessions({
    botRoot,
    home: process.env.HOME || '',
    codexHome: isBrainAllowed('codex', rawConfig) && process.env.CLAWBOT_CODEX_HOME ? getCodexHome(botRoot) : '',
    keepIds: referencedIds(botRoot, [sideConversation.id]),
    days: Number(config.session_cleanup_days ?? process.env.ROUTINE_SESSION_CLEANUP_DAYS ?? 14),
    mediaDays: Number(config.media_cleanup_days ?? 30),
    dryRun: process.env.ROUTINE_SESSION_CLEANUP_DRY_RUN === '1',
  });
  console.log(`[会话清理] ${describeCleanup(r)}`);
  return r;
}

function scheduleSessionCleanup() {
  const now = Date.now();
  const bj = new Date(now + 8 * 3600_000);
  let at = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - 8 * 3600_000 + CLEANUP_AT_MINUTES * 60_000;
  if (at <= now) at += 86400_000;
  const timer = setTimeout(() => {
    try { runSessionCleanup(); } catch (err) { console.warn('[会话清理] 出错:', err.message); }
    scheduleSessionCleanup();
  }, at - now + Math.floor(Math.random() * 10 * 60_000));
  timer.unref?.();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', name: '微信下旨入口', botRoot }));
  }
  if (req.method === 'POST' && url.pathname === '/webhook/wechat') {
    let config;
    try {
      config = loadConfig();
    } catch (err) {
      console.error('[Webhook 读取配置失败]:', err.message);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'config unavailable' }));
    }
    const authHeader = req.headers.authorization || '';
    const keyHeader = req.headers['x-webhook-key'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : keyHeader.trim();
    if (config.webhook_key && token !== config.webhook_key) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized: invalid webhook key' }));
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { from_user_id, message_text, context_token, message_id } = JSON.parse(body);
        if (!message_text) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Missing message_text' }));
        }
        enqueueInbox({
          message_id: message_id || `webhook-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          create_time_ms: Date.now(),
          from_user_id,
          message_text,
          context_token,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, queued: true }));
        pumpInbox().catch((err) => console.error('[收件箱处理异常]:', err));
      } catch (err) {
        console.error('[Webhook 处理异常]:', err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, HOST, () => {
  console.log(`[微信下旨入口] 本地 Webhook Routine 正在监听: http://${HOST}:${PORT}/webhook/wechat (工作目录: ${botRoot})`);
  const requeued = requeueProcessing();
  if (requeued > 0) console.log(`[收件箱] 上次有 ${requeued} 条消息没处理完，已放回队列重新处理。`);
  const pump = () => pumpInbox().catch((err) => console.error('[收件箱处理异常]:', err));
  pump();
  setInterval(pump, 1000);
  setInterval(
    () => checkCodexIdle({ botRoot, hasInFlight: inFlightMessageIds.size > 0, pushRateLimiter, appendLog })
      .then((switched) => { if (switched) lastBotReplyAt = Date.now(); })
      .catch((err) => console.error('[切换大脑] 检查出错:', err.message)),
    Number(process.env.ROUTINE_CODEX_IDLE_CHECK_MS) || 60_000
  );
  scheduleSessionCleanup();
  if (process.env.ROUTINE_SESSION_CLEANUP_ON_START === '1') {
    setTimeout(() => { try { runSessionCleanup(); } catch (err) { console.warn('[会话清理] 出错:', err.message); } }, 3000);
  }
});
