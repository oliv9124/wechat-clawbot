import crypto from 'node:crypto';
import fs from 'node:fs';
import { MEMORY_MAX_CHARS, TOPIC_MAX_CHARS } from '../memory_config.js';
import { agyAdapter, agyActiveCount } from './agy.js';
import { claudeAdapter, claudeActiveCount } from './claude.js';
import {
  codexAdapter,
  codexActiveCount,
  codexRotationReason,
  codexSkillsIndex,
} from './codex.js';
import { geminiAdapter, geminiActiveCount } from './gemini.js';
import {
  BrainQuotaCircuit,
  DEFAULT_QUOTA_COOLDOWN_MS,
  classifyQuotaError,
  clearBrainQuotaHit,
  consumeFailoverNoticeToken,
  formatFailoverNotice,
  getBrainQuotaState,
  isBrainQuotaBlocked,
  recordBrainQuotaHit,
  selectCandidateBrains,
} from './failover.js';
import {
  NO_AGY_MESSAGE,
  NO_CLAUDE_MESSAGE,
  NO_CODEX_MESSAGE,
  NO_GEMINI_MESSAGE,
  noBrainMessage,
  defaultBrainId,
  allowedBrains,
  isBrainAllowed,
  parseBrainCommand,
} from '../routine/commands.js';
import { conversationRotationReason, readStateAt, writeStateAt } from '../routine/delivery.js';
import {
  FULL_REPLIES_ON_NEW_SESSION,
  getRecentChatContext,
  hashBotRules,
  loadBotMemory,
  loadBotRules,
} from '../routine/memory_loader.js';

export {
  agyAdapter,
  codexAdapter,
  claudeAdapter,
  geminiAdapter,
  codexRotationReason,
  BrainQuotaCircuit,
  DEFAULT_QUOTA_COOLDOWN_MS,
  getBrainQuotaState,
  isBrainQuotaBlocked,
  recordBrainQuotaHit,
  clearBrainQuotaHit,
  selectCandidateBrains,
  NO_AGY_MESSAGE,
  NO_CLAUDE_MESSAGE,
  NO_CODEX_MESSAGE,
  NO_GEMINI_MESSAGE,
};

export const BRAIN_ADAPTERS = Object.freeze({
  agy: agyAdapter,
  codex: codexAdapter,
  claude: claudeAdapter,
  gemini: geminiAdapter,
});

const ACTIVE_COUNTERS = Object.freeze([
  agyActiveCount,
  codexActiveCount,
  claudeActiveCount,
  geminiActiveCount,
]);

export function getBrainAdapter(id) {
  const key = String(id || '').trim().toLowerCase();
  return BRAIN_ADAPTERS[key] || null;
}

export function listBrainAdapters(rawConfig = {}) {
  return allowedBrains(rawConfig).map((id) => getBrainAdapter(id)).filter(Boolean);
}

export function totalActiveBrains() {
  return ACTIVE_COUNTERS.reduce((sum, fn) => sum + fn(), 0);
}

export function resetAllBrainConversations(botRoot = process.cwd()) {
  const stateNames = new Set(['routine']);
  for (const adapter of Object.values(BRAIN_ADAPTERS)) {
    if (adapter?.stateName) stateNames.add(adapter.stateName);
  }
  const cleared = [];
  for (const stateName of stateNames) {
    const patch = stateName === 'codex'
      ? { conversation_id: null, conversation_tokens: 0, memory_hash: null }
      : { conversation_id: null, conversation_tokens: 0 };
    writeStateAt(stateName, patch, botRoot);
    cleared.push(stateName);
  }
  return cleared;
}

export function blockedBrainMessage(brainId) {
  const key = String(brainId || '').trim().toLowerCase();
  const adapter = getBrainAdapter(key);
  return noBrainMessage(adapter?.label || brainId);
}

export function resolveTurnBrain({ task = null, messageText = '', rawConfig = {}, brainState = {} } = {}) {
  const text = messageText || task?.message_text || '';
  const parts = Array.isArray(task?.parts) && task.parts.length ? task.parts : [text];
  const onceCmd = parts.map((p) => parseBrainCommand(p)).find((cmd) => cmd?.kind === 'once');
  if (onceCmd) {
    const rawTarget = onceCmd.brain || 'codex';
    const targetId = rawTarget === 'default' ? defaultBrainId(rawConfig) : rawTarget;
    if (!isBrainAllowed(targetId, rawConfig)) {
      return {
        brainId: targetId,
        adapter: null,
        oneShot: true,
        blockedReply: blockedBrainMessage(targetId),
      };
    }
    const adapter = getBrainAdapter(targetId) || agyAdapter;
    return {
      brainId: adapter.id,
      adapter,
      oneShot: true,
      blockedReply: null,
    };
  }
  const activeMode = typeof brainState?.mode === 'string' ? brainState.mode.trim().toLowerCase() : '';
  if (activeMode && isBrainAllowed(activeMode, rawConfig) && BRAIN_ADAPTERS[activeMode]) {
    return {
      brainId: activeMode,
      adapter: BRAIN_ADAPTERS[activeMode],
      oneShot: false,
      blockedReply: null,
    };
  }
  const fallbackId = defaultBrainId(rawConfig);
  const adapter = (isBrainAllowed(fallbackId, rawConfig) && getBrainAdapter(fallbackId))
    || listBrainAdapters(rawConfig)[0]
    || getBrainAdapter(fallbackId)
    || agyAdapter;
  return {
    brainId: adapter.id,
    adapter,
    oneShot: false,
    blockedReply: null,
  };
}

export function selectTurnConversation({
  brainId,
  useMainConversation,
  sideConversation,
  sideEpoch,
  generation,
  botRoot = process.cwd(),
}) {
  const adapter = getBrainAdapter(brainId);
  if (adapter?.stateless) {
    return { currentConvId: null, codexState: {}, useSide: false };
  }

  if (brainId === 'codex') {
    const codexState = useMainConversation ? readStateAt('codex', botRoot) : {};
    let currentConvId = useMainConversation ? codexState.conversation_id || null : null;
    const useSide = !useMainConversation && sideConversation.epoch === sideEpoch
      && sideConversation.generation === generation && !sideConversation.running;
    if (!useMainConversation) {
      if (useSide) sideConversation.running = true;
      console.log('[会话占用] 主会话正被后台任务使用，本条消息开临时 GPT 会话处理。');
    } else {
      const codexRotate = codexRotationReason(codexState, currentConvId);
      if (codexRotate) {
        console.log(`[会话轮换] ${codexRotate}，这条消息开新的 GPT 会话（最近的聊天和长期记忆照常带上）。`);
        currentConvId = null;
      }
    }
    return { currentConvId, codexState, useSide };
  }

  const stateName = adapter?.stateName || 'routine';
  const convState = useMainConversation ? readStateAt(stateName, botRoot) : {};
  let currentConvId = useMainConversation ? convState.conversation_id || null : null;
  const useSide = !useMainConversation && sideConversation.epoch === sideEpoch
    && sideConversation.generation === generation && !sideConversation.running;
  if (!useMainConversation) {
    if (useSide) {
      const sameSideBrain = !sideConversation.brain || sideConversation.brain === brainId;
      currentConvId = sameSideBrain ? sideConversation.id : null;
      if (!sameSideBrain) sideConversation.id = null;
      sideConversation.brain = brainId;
      sideConversation.running = true;
    }
    console.log(currentConvId
      ? '[会话占用] 主会话正被后台任务使用，本条消息接着用这段时间的临时会话。'
      : '[会话占用] 主会话正被后台任务使用，本条消息开临时会话处理（这段时间后面的消息接着用它）。');
  } else {
    const rotateReason = conversationRotationReason(convState, currentConvId);
    if (rotateReason) {
      console.log(`[会话轮换] ${rotateReason}，这条消息开新会话（最近的聊天和长期记忆照常带上）。`);
      currentConvId = null;
    }
  }
  return { currentConvId, codexState: {}, useSide };
}

export function saveTurnConversation(res, {
  useMainConversation,
  sameGeneration,
  currentConvId,
  memoryHash,
  botRoot = process.cwd(),
}) {
  if (!useMainConversation) return;
  const adapter = getBrainAdapter(res.brain);
  if (adapter?.stateless) return;
  if (!sameGeneration) {
    const baseForReset = res.previousConversationId !== undefined ? res.previousConversationId : currentConvId;
    if (res.conversationId && res.conversationId !== baseForReset) {
      console.log('[会话已重置] 任务期间用户重置了会话，不再回写这次的会话 ID。');
    }
    return;
  }
  const patch = {};
  const baseConv = res.previousConversationId !== undefined ? res.previousConversationId : currentConvId;
  if (res.conversationId && res.conversationId !== baseConv) {
    Object.assign(patch, { conversation_id: res.conversationId, conversation_started_at: Date.now() });
  }
  if (Number.isFinite(res.contextTokens)) patch.conversation_tokens = res.contextTokens;
  const effectiveHash = res.effectiveMemoryHash !== undefined ? res.effectiveMemoryHash : memoryHash;
  if (res.brain === 'codex') {
    Object.assign(patch, { memory_hash: effectiveHash, last_used_at: Date.now() });
  } else if (res.brain !== 'agy' && (res.conversationId || baseConv || Number.isFinite(res.contextTokens))) {
    patch.last_used_at = Date.now();
  }
  if (!Object.keys(patch).length) return;
  writeStateAt(adapter?.stateName || 'routine', patch, botRoot);
  if (patch.conversation_id) {
    const label = adapter?.replyTag ? ` ${adapter.replyTag}` : '';
    console.log(`[已持久化${label}会话记忆 ID]: ${res.conversationId}`);
  }
}

export function buildTurnPrompts({
  brainId,
  currentConvId,
  codexState = {},
  messageText,
  voiceFiles = [],
  userNickname = '主人',
  personaDesc = '【小助理】',
  forbiddenPrompt = '',
  botRoot = process.cwd(),
}) {
  const normalizedBrain = String(brainId || 'agy').trim().toLowerCase();
  const injectRules = normalizedBrain !== 'agy';
  const memorySection = loadBotMemory(messageText, botRoot);
  const botRules = injectRules ? loadBotRules(botRoot) : '';
  const rulesSection = botRules ? `\n\n${botRules}\n` : '';
  const rulesHash = injectRules ? hashBotRules(botRoot) : '';
  const freshRecent = getRecentChatContext(5, { fullReplies: FULL_REPLIES_ON_NEW_SESSION, botRoot });
  const recentChatSection = currentConvId ? getRecentChatContext(5, { botRoot }) : freshRecent;
  const promptHead = `[系统备注：当前微信对话用户为【${userNickname}】，助手身份为${personaDesc}。在所有回复中直接称呼用户为“${userNickname}”。${forbiddenPrompt}严禁修改全局AGENTS.md。若用户要求记住什么，按规则第 8 节记：每次聊天都用得上的写进 MEMORY.md（不超过 ${MEMORY_MAX_CHARS} 字），某个领域的结论写进 data/memory/topics/ 对应专题（每本不超过 ${TOPIC_MAX_CHARS} 字），资料原文放 data/memory/library/；同一件事改原来那一条，不要另加一条。]${memorySection}`;
  const validVoiceFiles = Array.isArray(voiceFiles)
    ? voiceFiles.filter((v) => v && typeof v.path === 'string' && v.path.trim())
    : [];
  const voiceAttachmentNote = validVoiceFiles.length > 0
    ? `\n${validVoiceFiles.map((v) => `[本轮用户微信语音原文件: ${v.path.trim()}（仅在用户要求声音克隆、保存音色或处理该音频时使用，普通对话无需读取此文件）]`).join('\n')}`
    : '';
  const promptTail = `\n[微信用户 ${userNickname}]: ${messageText}${voiceAttachmentNote}`;
  const codexSkills = normalizedBrain === 'codex' ? codexSkillsIndex(botRoot) : '';
  const hashInput = injectRules ? `${memorySection}\0${rulesHash}` : memorySection;
  const memoryHash = crypto.createHash('sha1').update(hashInput).digest('hex').slice(0, 16);
  const codexResume = normalizedBrain === 'codex' && Boolean(currentConvId);
  const memoryChanged = codexResume && codexState.memory_hash !== memoryHash;
  const codexResumeHead = `[系统备注：接着上面的对话。微信用户仍是【${userNickname}】，你的身份仍是${personaDesc}，直接称呼用户为“${userNickname}”。${forbiddenPrompt}要记东西照规则第 8 节记。]${memoryChanged ? `\n[记忆有更新，以下面这份为准]${memorySection}${rulesSection}` : ''}`;
  const fullMessage = codexResume
    ? `${codexResumeHead}${recentChatSection}${promptTail}`
    : `${promptHead}${rulesSection}${codexSkills}${recentChatSection}${promptTail}`;
  const freshMessage = `${promptHead}${rulesSection}${codexSkills}${freshRecent}${promptTail}`;
  if (codexResume) console.log(`[GPT 接着聊] 记忆${memoryChanged ? '有更新，这次带上' : '没变，不重复发'}（这条提示词 ${[...fullMessage].length} 字）`);
  return {
    promptHead,
    promptTail,
    freshRecent,
    memoryHash,
    fullMessage,
    freshMessage,
  };
}

const PROMPT_HEAD_MARKER = '同一件事改原来那一条，不要另加一条。]';

function extractMessageFromTail(promptTail, fullMessage) {
  const tail = String(promptTail || '');
  const m = tail.match(/\[微信用户 [^\]]+\]:\s*([\s\S]*)$/);
  if (m) return m[1];
  return tail.trim() || String(fullMessage || '');
}

function extractPersonaFromPromptHead(promptHead) {
  const head = String(promptHead || '');
  const m = head.match(/当前微信对话用户为【([^】]+)】.*助手身份为([^。]+)。/);
  const forbiddenMatch = head.match(/(严禁称呼用户为“[^”]+”。)/);
  return {
    userNickname: m?.[1] || '主人',
    personaDesc: m?.[2] || '【小助理】',
    forbiddenPrompt: forbiddenMatch?.[1] || '',
  };
}

function prepareCrossBrainTurn({
  sourceBrainId,
  targetBrainId,
  useMainConversation,
  promptHead,
  promptTail,
  freshRecent,
  fullMessage,
  botRoot,
}) {
  const targetAdapter = getBrainAdapter(targetBrainId) || agyAdapter;
  let targetConvId = null;
  let targetCodexState = {};

  if (useMainConversation && !targetAdapter.stateless) {
    if (targetBrainId === 'codex') {
      targetCodexState = readStateAt('codex', botRoot);
      targetConvId = targetCodexState.conversation_id || null;
      const rotate = codexRotationReason(targetCodexState, targetConvId);
      if (rotate) {
        console.log(`[会话轮换] ${rotate}，容灾切换开新的 GPT 会话。`);
        targetConvId = null;
      }
    } else {
      const stateName = targetAdapter.stateName || 'routine';
      const convState = readStateAt(stateName, botRoot);
      targetConvId = convState.conversation_id || null;
      const rotate = conversationRotationReason(convState, targetConvId);
      if (rotate) {
        console.log(`[会话轮换] ${rotate}，容灾切换开新会话。`);
        targetConvId = null;
      }
    }
  }

  const headStr = typeof promptHead === 'string' ? promptHead : '';
  const tailStr = typeof promptTail === 'string' ? promptTail : '';
  const messageText = extractMessageFromTail(tailStr, fullMessage);

  let memorySection = '';
  let effectivePromptHead = headStr;
  const markerIdx = headStr.indexOf(PROMPT_HEAD_MARKER);
  if (markerIdx >= 0) {
    memorySection = headStr.slice(markerIdx + PROMPT_HEAD_MARKER.length);
  } else {
    memorySection = loadBotMemory(messageText, botRoot);
    if (memorySection && !headStr.includes(memorySection)) {
      effectivePromptHead = `${headStr}${memorySection}`;
    }
  }

  const injectRules = targetBrainId !== 'agy';
  const botRules = injectRules ? loadBotRules(botRoot) : '';
  const rulesSection = botRules ? `\n\n${botRules}\n` : '';
  const rulesHash = injectRules ? hashBotRules(botRoot) : '';
  const hashInput = injectRules ? `${memorySection}\0${rulesHash}` : memorySection;
  const effectiveMemoryHash = crypto.createHash('sha1').update(hashInput).digest('hex').slice(0, 16);

  const codexResume = targetBrainId === 'codex' && Boolean(targetConvId);
  const codexSkills = targetBrainId === 'codex' ? codexSkillsIndex(botRoot) : '';
  const effectiveFreshRecent = freshRecent !== undefined
    ? freshRecent
    : getRecentChatContext(5, { fullReplies: FULL_REPLIES_ON_NEW_SESSION, botRoot });
  const recentChatSection = targetConvId
    ? getRecentChatContext(5, { botRoot })
    : effectiveFreshRecent;

  const fromLabel = getBrainAdapter(sourceBrainId)?.label || sourceBrainId;
  const failoverSysNote = `\n[系统备注：主人这条本来要交给 ${fromLabel}，但 ${fromLabel} 的额度当前在冷却中，这条由你直接回答；不要去找别的模型或 ${fromLabel} 代答，也不用提额度的事（系统会按需在回复末尾说明）。]`;

  let promptText;
  if (codexResume) {
    const { userNickname, personaDesc, forbiddenPrompt } = extractPersonaFromPromptHead(headStr);
    const memoryChanged = targetCodexState.memory_hash !== effectiveMemoryHash;
    const codexResumeHead = `[系统备注：接着上面的对话。微信用户仍是【${userNickname}】，你的身份仍是${personaDesc}，直接称呼用户为“${userNickname}”。${forbiddenPrompt}要记东西照规则第 8 节记。]${memoryChanged ? `\n[记忆有更新，以下面这份为准]${memorySection}${rulesSection}` : ''}`;
    promptText = `${codexResumeHead}${recentChatSection}${failoverSysNote}${tailStr}`;
  } else {
    promptText = `${effectivePromptHead}${rulesSection}${codexSkills}${recentChatSection}${failoverSysNote}${tailStr}`;
  }

  const freshPrompt = `${effectivePromptHead}${rulesSection}${codexSkills}${effectiveFreshRecent}${failoverSysNote}${tailStr}`;

  return {
    adapter: targetAdapter,
    conversationId: targetConvId,
    promptText,
    freshPrompt,
    effectiveMemoryHash,
  };
}

export async function executeBrainTurn({
  brainId,
  fullMessage,
  currentConvId,
  freshMessage,
  replyTagsFile,
  useMainConversation,
  promptHead,
  promptTail,
  freshRecent,
  botRoot = process.cwd(),
  rawConfig = {},
  env = process.env,
  now: injectedNow = null,
}) {
  const nowFn = () => (Number.isFinite(injectedNow) ? Number(injectedNow) : Date.now());
  const defBrain = defaultBrainId(rawConfig);
  const preferredBrain = String(brainId || defBrain || 'agy').trim().toLowerCase();
  const allowed = allowedBrains(rawConfig);
  const candidatePool = allowed.includes(preferredBrain) ? allowed : [preferredBrain, ...allowed];

  const selection = selectCandidateBrains({
    preferredBrain,
    defaultBrain: defBrain,
    allowedBrains: candidatePool,
    botRoot,
    now: nowFn(),
  });

  if (selection.allBlocked) {
    const blockedNow = nowFn();
    const exhaustedList = candidatePool.map((id) => {
      const st = getBrainQuotaState(id, botRoot, blockedNow);
      return {
        brain: st.brainId,
        resetsAt: st.resetsAt && st.resetsAt > blockedNow ? st.resetsAt : st.untilMs,
        hasExactReset: st.hasExactReset,
      };
    });
    const reqState = getBrainQuotaState(preferredBrain, botRoot, blockedNow);
    const reqReset = reqState.resetsAt && reqState.resetsAt > blockedNow
      ? reqState.resetsAt
      : (reqState.untilMs || selection.earliestResetAt || null);
    const err = new Error('All allowed brains are currently in quota cooldown');
    err.agentFailure = 'quota';
    err.brain = preferredBrain;
    err.allBrainsExhausted = true;
    err.earliestResetsAt = selection.earliestResetAt;
    err.exhaustedBrains = exhaustedList;
    err.quota = { resetsAt: reqReset };
    if (preferredBrain === 'agy') {
      err.agyQuota = { resetsAt: reqReset };
    }
    throw err;
  }

  const preSkipped = selection.preSkipped;
  let lastQuotaErr = null;

  for (let i = 0; i < selection.length; i++) {
    const candidateId = selection[i];
    const adapter = getBrainAdapter(candidateId) || agyAdapter;
    const isCrossBrain = candidateId !== preferredBrain;

    if (i > 0 && replyTagsFile) {
      try { fs.unlinkSync(replyTagsFile); } catch {}
    }

    let previousConvId = currentConvId;
    let effectiveMemoryHash;
    let turnArgs;

    if (!isCrossBrain) {
      turnArgs = {
        promptText: fullMessage,
        conversationId: currentConvId,
        freshPrompt: freshMessage,
        tagsFile: replyTagsFile,
        botRoot,
        env,
        rawConfig,
      };
    } else {
      const prepared = prepareCrossBrainTurn({
        sourceBrainId: preferredBrain,
        targetBrainId: candidateId,
        useMainConversation,
        promptHead,
        promptTail,
        freshRecent,
        fullMessage,
        botRoot,
      });
      previousConvId = prepared.conversationId;
      effectiveMemoryHash = prepared.effectiveMemoryHash;
      turnArgs = {
        promptText: prepared.promptText,
        conversationId: prepared.conversationId,
        freshPrompt: prepared.freshPrompt,
        tagsFile: replyTagsFile,
        botRoot,
        env,
        rawConfig,
      };
    }

    try {
      const res = await adapter.runTurn(turnArgs);
      const doneNow = nowFn();
      clearBrainQuotaHit(candidateId, botRoot, doneNow);
      if (candidateId === 'codex') {
        try { writeStateAt('brain', { last_used_at: doneNow }, botRoot); } catch {}
      }

      if (!isCrossBrain) {
        return res;
      }

      const noticeToken = consumeFailoverNoticeToken(preferredBrain, botRoot, doneNow);
      const fromState = noticeToken.state;
      const resetsAt = fromState.resetsAt && fromState.resetsAt > doneNow
        ? fromState.resetsAt
        : (fromState.untilMs || null);

      const failoverNotice = noticeToken.shouldNotify
        ? formatFailoverNotice({
            fromBrain: preferredBrain,
            toBrain: candidateId,
            resetsAt: fromState.resetsAt,
            untilMs: fromState.untilMs,
            now: doneNow,
          })
        : null;

      const adapterNotice = typeof res.notice === 'string' && res.notice.trim() ? res.notice.trim() : null;
      const finalNotice = failoverNotice && adapterNotice
        ? `${adapterNotice}\n${failoverNotice}`
        : (failoverNotice || adapterNotice || null);

      console.log(
        `[大脑容灾切换] ${preferredBrain} -> ${candidateId}（${preSkipped && i === 0 ? '冷却期预跳过' : '当轮撞墙兜底'}${noticeToken.shouldNotify ? '，附首次提示' : '，静默路由'}）`
      );

      return {
        ...res,
        previousConversationId: previousConvId,
        ...(effectiveMemoryHash !== undefined ? { effectiveMemoryHash } : {}),
        notice: finalNotice,
        failover: {
          from: preferredBrain,
          to: candidateId,
          reason: 'quota',
          resets_at: resetsAt,
          pre_skipped: Boolean(preSkipped),
        },
      };
    } catch (err) {
      const failNow = nowFn();
      if (candidateId === 'codex') {
        try { writeStateAt('brain', { last_used_at: failNow }, botRoot); } catch {}
      }

      const quotaInfo = classifyQuotaError(err, candidateId, failNow);
      if (!quotaInfo) {
        throw err;
      }

      const recorded = recordBrainQuotaHit(
        candidateId,
        {
          hitAt: failNow,
          resetsAt: quotaInfo.resetsAt,
          message: quotaInfo.message,
        },
        botRoot,
        failNow
      );

      if (err.agentFailure !== 'quota' && err.agentFailure !== 'agy_quota') {
        err.agentFailure = candidateId === 'agy' ? 'agy_quota' : 'quota';
      }
      if (!err.brain) err.brain = candidateId;
      const effectiveReset = recorded?.resetsAt && recorded.resetsAt > failNow
        ? recorded.resetsAt
        : (recorded?.untilMs || null);
      if (err.agentFailure === 'agy_quota') {
        err.agyQuota = { ...(err.agyQuota || {}), resetsAt: effectiveReset };
      } else {
        err.quota = { ...(err.quota || {}), resetsAt: effectiveReset };
      }

      lastQuotaErr = err;
    }
  }

  const finalNow = nowFn();
  if (candidatePool.length > 1 && lastQuotaErr) {
    const exhaustedList = candidatePool.map((id) => {
      const st = getBrainQuotaState(id, botRoot, finalNow);
      return {
        brain: st.brainId,
        resetsAt: st.resetsAt && st.resetsAt > finalNow ? st.resetsAt : st.untilMs,
        hasExactReset: st.hasExactReset,
      };
    });
    const finiteExpiries = exhaustedList.map((x) => x.resetsAt).filter((t) => Number.isFinite(t) && t > 0);
    lastQuotaErr.allBrainsExhausted = true;
    lastQuotaErr.exhaustedBrains = exhaustedList;
    lastQuotaErr.earliestResetsAt = finiteExpiries.length > 0 ? Math.min(...finiteExpiries) : null;
  }

  throw lastQuotaErr || new Error('All allowed brains failed due to quota exhaustion');
}
