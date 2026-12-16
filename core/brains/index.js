import crypto from 'node:crypto';
import { MEMORY_MAX_CHARS, TOPIC_MAX_CHARS } from '../memory_config.js';
import { agyAdapter, agyActiveCount } from './agy.js';
import { claudeAdapter, claudeActiveCount } from './claude.js';
import {
  codexAdapter,
  codexActiveCount,
  codexQuotaExhausted,
  codexRotationReason,
  codexSkillsIndex,
  quotaPct,
} from './codex.js';
import { geminiAdapter, geminiActiveCount } from './gemini.js';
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
  bjWhen,
} from '../routine/commands.js';
import { conversationRotationReason, readStateAt, takeReplyTags, writeStateAt } from '../routine/delivery.js';
import {
  FULL_REPLIES_ON_NEW_SESSION,
  getRecentChatContext,
  loadBotMemory,
} from '../routine/memory_loader.js';

export {
  agyAdapter,
  codexAdapter,
  claudeAdapter,
  geminiAdapter,
  codexRotationReason,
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
    if (res.conversationId && res.conversationId !== currentConvId) {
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
  if (res.brain === 'codex') {
    Object.assign(patch, { memory_hash: memoryHash, last_used_at: Date.now() });
  } else if (res.brain !== 'agy' && (res.conversationId || currentConvId || Number.isFinite(res.contextTokens))) {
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
  userNickname = '主人',
  personaDesc = '【小助理】',
  forbiddenPrompt = '',
  botRoot = process.cwd(),
}) {
  const memorySection = loadBotMemory(messageText, botRoot);
  const freshRecent = getRecentChatContext(5, { fullReplies: FULL_REPLIES_ON_NEW_SESSION, botRoot });
  const recentChatSection = currentConvId ? getRecentChatContext(5, { botRoot }) : freshRecent;
  const promptHead = `[系统备注：当前微信对话用户为【${userNickname}】，助手身份为${personaDesc}。在所有回复中直接称呼用户为“${userNickname}”。${forbiddenPrompt}严禁修改全局AGENTS.md。若用户要求记住什么，按规则第 8 节记：每次聊天都用得上的写进 MEMORY.md（不超过 ${MEMORY_MAX_CHARS} 字），某个领域的结论写进 data/memory/topics/ 对应专题（每本不超过 ${TOPIC_MAX_CHARS} 字），资料原文放 data/memory/library/；同一件事改原来那一条，不要另加一条。]${memorySection}`;
  const promptTail = `\n[微信用户 ${userNickname}]: ${messageText}`;
  const codexSkills = brainId === 'codex' ? codexSkillsIndex(botRoot) : '';
  const memoryHash = crypto.createHash('sha1').update(memorySection).digest('hex').slice(0, 16);
  const codexResume = brainId === 'codex' && Boolean(currentConvId);
  const memoryChanged = codexResume && codexState.memory_hash !== memoryHash;
  const codexResumeHead = `[系统备注：接着上面的对话。微信用户仍是【${userNickname}】，你的身份仍是${personaDesc}，直接称呼用户为“${userNickname}”。${forbiddenPrompt}要记东西照规则第 8 节记。]${memoryChanged ? `\n[记忆有更新，以下面这份为准]${memorySection}` : ''}`;
  const fullMessage = codexResume ? `${codexResumeHead}${recentChatSection}${promptTail}` : `${promptHead}${codexSkills}${recentChatSection}${promptTail}`;
  const freshMessage = `${promptHead}${codexSkills}${freshRecent}${promptTail}`;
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

export function executeBrainTurn({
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
}) {
  const fallbackId = defaultBrainId(rawConfig);
  const fallbackAdapter = fallbackId !== 'codex' && isBrainAllowed(fallbackId, rawConfig)
    ? getBrainAdapter(fallbackId)
    : null;

  const rejectCodexQuota = (win, sourceErr = null) => {
    const q = readStateAt('codex_quota', botRoot);
    const w = win || [q.secondary, q.primary].find((x) => x && quotaPct(x) >= 100 && Number(x.resets_at) * 1000 > Date.now()) || null;
    const resetsAt = w && Number(w.resets_at) > 0
      ? Number(w.resets_at) * 1000
      : (sourceErr?.quota?.resetsAt ?? null);
    const err = sourceErr || new Error('Codex processing failed: GPT 额度用完了');
    err.agentFailure = 'quota';
    err.brain = 'codex';
    err.quota = { resetsAt };
    if (!err.tags && replyTagsFile) {
      err.tags = takeReplyTags(replyTagsFile);
    }
    return Promise.reject(err);
  };

  const codexQuotaFallback = async (win, sourceErr = null) => {
    if (!fallbackAdapter) {
      return rejectCodexQuota(win, sourceErr);
    }
    const q = readStateAt('codex_quota', botRoot);
    const w = win || [q.secondary, q.primary].find((x) => x && quotaPct(x) >= 100 && Number(x.resets_at) * 1000 > Date.now()) || null;
    const when = w ? bjWhen(w.resets_at) : '';
    const switched = readStateAt('brain', botRoot).mode === 'codex';
    if (switched) writeStateAt('brain', { mode: fallbackAdapter.id, changed_at: Date.now(), quota_off_at: Date.now() }, botRoot);
    console.log(`[GPT 额度用完] 这条改用 ${fallbackAdapter.label}${switched ? '，GPT 模式也切回去了' : ''}`);
    const agyState = useMainConversation && !fallbackAdapter.stateless ? readStateAt(fallbackAdapter.stateName, botRoot) : {};
    let agyConv = useMainConversation && !fallbackAdapter.stateless ? agyState.conversation_id || null : null;
    if (agyConv && conversationRotationReason(agyState, agyConv)) agyConv = null;
    const note = '\n[系统备注：主人这条本来要交给 GPT，但 GPT 的额度用完了，这条由你直接回答；不要去找别的模型或 GPT 代答，也不用提额度的事（系统会在回复末尾说明）。]';
    const res = await fallbackAdapter.runTurn({
      promptText: `${promptHead}${agyConv ? getRecentChatContext(5, { botRoot }) : freshRecent}${note}${promptTail}`,
      conversationId: agyConv,
      freshPrompt: `${promptHead}${freshRecent}${note}${promptTail}`,
      tagsFile: replyTagsFile,
      botRoot,
      rawConfig,
    });
    return {
      ...res,
      previousConversationId: agyConv,
      notice: `（GPT 额度用完了${when ? `，${when} 恢复` : ''}。这条先用默认大脑回答${switched ? '，也已经切回默认大脑' : ''}；${when ? '恢复以后' : '过一阵'}说「切到 GPT」再用。）`,
    };
  };

  if (brainId !== 'codex') {
    const adapter = getBrainAdapter(brainId) || agyAdapter;
    return adapter.runTurn({
      promptText: fullMessage,
      conversationId: currentConvId,
      freshPrompt: freshMessage,
      tagsFile: replyTagsFile,
      botRoot,
      rawConfig,
    });
  }

  const exhausted = codexQuotaExhausted(botRoot);
  if (exhausted) {
    return codexQuotaFallback(exhausted);
  }

  return codexAdapter.runTurn({
    promptText: fullMessage,
    conversationId: currentConvId,
    freshPrompt: freshMessage,
    tagsFile: replyTagsFile,
    botRoot,
  })
    .catch((err) => (err.agentFailure === 'quota' ? codexQuotaFallback(null, err) : Promise.reject(err)))
    .finally(() => {
      try { writeStateAt('brain', { last_used_at: Date.now() }, botRoot); } catch {}
    });
}
