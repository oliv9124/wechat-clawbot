import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  sendWechatReply,
  loadConfig,
  writeJsonAtomic,
} from '../wechat_reply.js';
import { listPending } from '../inbox.js';
import { UPGRADE_COMMAND, STATUS_QUESTION } from './merger.js';
import { ownerBotName, findBotByName, parseMemoryCommand, showChanges, undoItems } from '../memory_history.js';
import { parseCredentialCommand, saveSkillCredential, credentialHelp, isInstalled } from '../skills.js';
import {
  CLAUDE_EFFORT_LEVELS,
  menuPick,
  listAgyModels,
  accountDefaultModel,
  chosenModel,
  brainMenuItems,
  brainMenuText,
  modelMenuItems,
  modelMenuText,
  modelUnavailableNotice,
  modelErrorHint,
  listCodexModels,
  codexConfig,
  codexDefaultModel,
  codexDefaultEffort,
  chosenCodexModel,
  chosenEffort,
  codexModelMenuItems,
  codexModelMenuText,
  effortMenuItems,
  effortMenuText,
  effortName,
  listClaudeModels,
  chosenClaudeModel,
  chosenClaudeEffort,
  claudeModelMenuItems,
  claudeModelMenuText,
  claudeEffortMenuText,
  listGeminiModels,
  chosenGeminiModel,
  geminiModelMenuItems,
  geminiModelMenuText,
} from '../brain_menu.js';
import { readAgyUsage, readCodexLimits, quotaReportText } from '../quota.js';
import {
  bjWhen,
  readStateAt,
  writeStateAt,
  agentLoginNotice,
  timeoutNotice,
  formatFriendlyError,
} from './delivery.js';
import {
  getCodexExe,
  getCodexHome,
  codexQuotaExhausted,
  codexQuotaReport,
  codexActiveCount,
} from '../brains/codex.js';
import { readClaudeQuota } from '../brains/claude.js';
import { readGeminiQuota } from '../brains/gemini.js';
import {
  FAILOVER_BRAIN_NAMES,
  formatBrainHealthNote,
  getBrainQuotaState,
  selectCandidateBrains,
} from '../brains/failover.js';
import {
  handleProposalCommand,
  isAdminBot as isProposalAdminBot,
  parseProposalCommand,
} from './proposals.js';

export { bjWhen };
export const BRAIN_LABELS = Object.freeze({
  agy: 'Antigravity',
  codex: 'GPT',
  claude: 'Claude',
  gemini: 'Gemini',
});
export const noBrainMessage = (label) => `这个号没开 ${BRAIN_LABELS[label] || label} 大脑，要用的话请管理员开一下。`;
export const NO_CODEX_MESSAGE = noBrainMessage('GPT');
export const NO_CLAUDE_MESSAGE = noBrainMessage('Claude');
export const NO_AGY_MESSAGE = noBrainMessage('Antigravity');
export const NO_GEMINI_MESSAGE = noBrainMessage('Gemini');

export function readRawBotConfig(botRoot = process.cwd()) {
  const sameCwd = path.resolve(botRoot) === path.resolve(process.cwd());
  const configPath = sameCwd && process.env.BOT_CONFIG_PATH
    ? process.env.BOT_CONFIG_PATH
    : path.join(botRoot, 'config.json');
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

export function defaultBrainId(rawConfig = {}) {
  const raw = typeof rawConfig?.default_brain === 'string' ? rawConfig.default_brain.trim().toLowerCase() : '';
  return raw || 'agy';
}

export function allowedBrains(rawConfig = {}) {
  const rawAllowed = Array.isArray(rawConfig?.allowed_brains)
    ? rawConfig.allowed_brains
    : (typeof rawConfig?.allowed_brains === 'string' ? rawConfig.allowed_brains.split(',') : null);
  if (rawAllowed) {
    const normalized = [...new Set(rawAllowed.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))];
    if (normalized.length > 0) return normalized;
  }
  const def = defaultBrainId(rawConfig);
  const out = [def];
  for (const [flag, id] of [
    ['codex_brain', 'codex'],
    ['claude_brain', 'claude'],
    ['gemini_brain', 'gemini'],
  ]) {
    if (rawConfig?.[flag] && !out.includes(id)) out.push(id);
  }
  return out;
}

export function isBrainAllowed(brainId, rawConfig = {}) {
  const id = String(brainId || '').trim().toLowerCase();
  return Boolean(id) && allowedBrains(rawConfig).includes(id);
}

export function isAdminBot(botRoot = process.cwd(), rawConfig = readRawBotConfig(botRoot)) {
  return isProposalAdminBot(botRoot, rawConfig);
}

export function resolveBotName(name, botsDir, config = {}, {
  botRoot = process.cwd(),
  rawConfig = readRawBotConfig(botRoot),
  managed = false,
} = {}) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;
  const self = path.basename(botRoot);
  const selfNames = new Set(
    [self, config?.bot_name, rawConfig?.bot_name]
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (selfNames.has(want)) {
    return self;
  }
  if (!isAdminBot(botRoot, rawConfig)) return null;
  if (!managed) return findBotByName(name, { botsDir });
  let list = [];
  try { list = readStateAt('manager_bots', botRoot); } catch {}
  const hit = (Array.isArray(list) ? list : []).find(
    (b) => String(b.bot).toLowerCase() === want || String(b.name).toLowerCase() === want
  );
  return hit ? hit.bot : null;
}

export function cleanOldRequests(botRoot = process.cwd()) {
  const dir = path.join(botRoot, 'data', 'requests');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return; }
  for (const f of files) {
    try {
      if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 600_000) fs.rmSync(path.join(dir, f), { force: true });
    } catch {}
  }
}

export function parseBrainCommand(text) {
  const raw = String(text || '').trim();
  const named = raw.replace(/^[@＠]?[^\s，,：:。.!！?？]{1,6}[，,：:\s]+/, '');
  for (const t of named === raw ? [raw] : [raw, named]) {
    const c = t.replace(/[\s。.!！~～?？]+$/u, '');
    if (/^(\/brains?|大脑|查大脑|看大脑|切换大脑|换大脑)$/i.test(c)) return { kind: 'brain_menu' };
    if (/^(模型|查模型|看模型|切模型|换模型|有哪些模型)$/.test(c)) return { kind: 'model_menu' };
    if (/^(查|看|切|换)?\s*(gpt|codex)\s*的?\s*模型$|^(gpt|codex)\s*有哪些模型$/i.test(c)) return { kind: 'gpt_model_menu' };
    if (/^(查|看|切|换)?\s*claude\s*的?\s*模型$|^claude\s*有哪些模型$/i.test(c)) return { kind: 'claude_model_menu' };
    if (/^(查|看|切|换)?\s*gemini\s*的?\s*模型$|^gemini\s*有哪些模型$/i.test(c)) return { kind: 'gemini_model_menu' };
    if (/^(查|看|切|换)?\s*(agy|antigravity)\s*的?\s*模型$|^(agy|antigravity)\s*有哪些模型$/i.test(c)) return { kind: 'agy_model_menu' };
    if (/^(查|看|切|换|改)?\s*claude\s*的?\s*(推理(强度)?|思考强度)$/i.test(c)) return { kind: 'claude_effort_menu' };
    if (/^(查|看|切|换|改)?\s*(gpt|codex)\s*的?\s*(推理(强度)?|思考强度)$/i.test(c)) return { kind: 'gpt_effort_menu' };
    if (/^(查|看|切|换|改)?\s*(推理(强度)?|思考强度)$/i.test(c)) return { kind: 'effort_menu' };
    if (/^(切回默认|恢复默认|恢复默认模型|用默认模型)$/.test(c)) return { kind: 'reset' };
    if (/^(((切到|切换到|换成|改用)\s*(gpt|codex)|(用|换|调用|切|切换|开)\s*(gpt|codex))(\s*(模式|回答))?|(gpt|codex)\s*模式)$/i.test(c)) {
      return { kind: 'switch', brain: 'codex' };
    }
    if (/^(((切到|切换到|换成|改用)\s*claude|(用|换|调用|切|切换|开)\s*claude)(\s*(模式|回答))?|claude\s*模式)$/i.test(c)) {
      return { kind: 'switch', brain: 'claude' };
    }
    if (/^(((切到|切换到|换成|改用)\s*gemini|(用|换|调用|切|切换|开)\s*gemini)(\s*(模式|回答))?|gemini\s*模式)$/i.test(c)) {
      return { kind: 'switch', brain: 'gemini' };
    }
    if (/^(((切到|切换到|换成|改用)\s*(agy|antigravity)|(用|换|调用|切|切换|开)\s*(agy|antigravity))(\s*(模式|回答))?|(agy|antigravity)\s*模式)$/i.test(c)) {
      return { kind: 'switch', brain: 'agy' };
    }
    if (/^(切回来|切回去|换回来|切回默认大脑|用默认大脑|退出\s*(gpt|codex|claude|gemini)(\s*模式)?)$/i.test(c)) {
      return { kind: 'back_default' };
    }
    if (/^(查(一下|下|看|询)?|看(一下|下)?)?\s*(我的?\s*)?((gpt|codex|claude|gemini|agy|antigravity|大脑|两边|两个大脑|三个大脑|四个大脑|各(个)?大脑|所有大脑)\s*的?\s*)?(额度|用量|余量|配额)(还剩多少|还有多少|剩多少|怎么样|多少|情况)?$/i.test(c)) {
      return { kind: 'quota' };
    }

    const claudeOnce = t.match(/^(?:(?:用|让|请|叫|调用)\s*claude\s*[，,:：]?\s*|claude\s*[:：，,]\s*)(\S[\s\S]*)$/i);
    if (claudeOnce) return { kind: 'once', brain: 'claude', prompt: claudeOnce[1].trim() };

    const geminiOnce = t.match(/^(?:(?:用|让|请|叫|调用)\s*gemini(?:\s+[，,:：]?\s*|[，,:：]\s*|(?=[^\sA-Za-z0-9_-]))|gemini\s*[:：，,]\s*)(\S[\s\S]*)$/i);
    if (geminiOnce) return { kind: 'once', brain: 'gemini', prompt: geminiOnce[1].trim() };

    const agyOnce = t.match(/^(?:(?:用|让|请|叫|调用)\s*(?:agy|antigravity)\s*[，,:：]?\s*|(?:agy|antigravity)\s*[:：，,]\s*)(\S[\s\S]*)$/i);
    if (agyOnce) return { kind: 'once', brain: 'agy', prompt: agyOnce[1].trim() };

    const defOnce = t.match(/^(?:用|让|请|叫|调用)\s*默认大脑\s*[，,:：]?\s*(\S[\s\S]*)$/i);
    if (defOnce) return { kind: 'once', brain: 'default', prompt: defOnce[1].trim() };

    const gptOnce = t.match(/^(?:(?:用|让|请|叫|调用|切换到|切换|切到|切|换成|换|改用|开)?\s*gpt\s*[，,:：]?\s*|(?:用|让|请|叫|调用|切换到|切换|切到|切|换成|换|改用|开)\s*codex\s*[，,:：]?\s*|codex\s*[:：，,]\s*)(\S[\s\S]*)$/i);
    if (gptOnce) return { kind: 'once', brain: 'codex', prompt: gptOnce[1].trim() };
  }
  return null;
}

export function isMenuPick(text, botRoot = process.cwd()) {
  try {
    return Boolean(menuPick(text, readStateAt('brain', botRoot)));
  } catch {
    return false;
  }
}

export function withModelHint(text, err) {
  return err?.chosenModel && err.agentFailure !== 'auth' ? `${text}\n${modelErrorHint(err.chosenModel.name)}` : text;
}

export function agyQuotaNotice(q, rawConfig = {}) {
  const when = q?.resetsAt ? bjWhen(q.resetsAt / 1000) : '';
  const codexEnabled = isBrainAllowed('codex', rawConfig);
  const claudeEnabled = isBrainAllowed('claude', rawConfig);
  const geminiEnabled = isBrainAllowed('gemini', rawConfig);
  const alt = codexEnabled
    ? '急的话说「切到 GPT」先用 GPT；'
    : (claudeEnabled
      ? '急的话说「切到 claude」先用 Claude；'
      : (geminiEnabled ? '急的话说「切到 gemini」先用 Gemini；' : ''));
  return `默认大脑（Antigravity）的额度用完了${when ? `，大约${when} 恢复` : '，要过一阵才能恢复'}。${alt}发「额度」可以看还剩多少。`;
}

function inferQuotaBrainId(err) {
  const explicit = typeof err?.brain === 'string' ? err.brain.trim().toLowerCase() : '';
  if (explicit) return explicit;
  const msg = String(err?.message || '');
  if (/claude/i.test(msg)) return 'claude';
  if (/gemini/i.test(msg)) return 'gemini';
  if (/codex|gpt/i.test(msg)) return 'codex';
  if (/antigravity|\bagy\b/i.test(msg)) return 'agy';
  return '';
}

function switchHintForBrain(altId, defBrain) {
  if (!altId) return '';
  if (altId === defBrain) {
    return `急的话说「切回默认大脑」先用 ${BRAIN_LABELS[altId] || altId}；`;
  }
  if (altId === 'codex') return '急的话说「切到 GPT」先用 GPT；';
  if (altId === 'claude') return '急的话说「切到 claude」先用 Claude；';
  if (altId === 'gemini') return '急的话说「切到 gemini」先用 Gemini；';
  if (altId === 'agy') return '急的话说「切到 agy」先用 Antigravity；';
  return '';
}

export function brainQuotaNotice(brainId, q = null, rawConfig = {}) {
  const id = String(brainId || '').trim().toLowerCase();
  const defBrain = defaultBrainId(rawConfig);
  if (id === 'agy' && defBrain === 'agy') {
    return agyQuotaNotice(q, rawConfig);
  }
  const label = BRAIN_LABELS[id] || id || '当前';
  const isDefault = Boolean(id) && defBrain === id;
  const subject = isDefault ? `默认大脑（${label}）` : `${label} 大脑`;
  const rawResets = Number(q?.resetsAt ?? q?.resets_at) || 0;
  const resetsSec = rawResets > 1e11 ? rawResets / 1000 : rawResets;
  const when = resetsSec > 0 ? bjWhen(resetsSec) : '';
  const candidates = [defBrain, 'agy', 'codex', 'claude', 'gemini'];
  const altId = candidates.find((cand) => cand && cand !== id && isBrainAllowed(cand, rawConfig)) || '';
  const alt = switchHintForBrain(altId, defBrain);
  return `${subject}触发了限流或额度已用完${when ? `，大约${when} 恢复` : '，要过一阵才能恢复'}。${alt}发「额度」可以看当前状态。`;
}

function allBrainsExhaustedNotice(err) {
  const list = Array.isArray(err?.exhaustedBrains) ? err.exhaustedBrains : [];
  const earliestSec = Number(err?.earliestResetsAt) > 0 ? Number(err.earliestResetsAt) / 1000 : 0;
  const earliestWhen = earliestSec > 0 ? bjWhen(earliestSec) : '';
  const perBrain = list
    .map((item) => {
      const label = BRAIN_LABELS[item.brain] || item.brain;
      const w = Number(item.resetsAt) > 0 ? bjWhen(Number(item.resetsAt) / 1000) : '';
      return `${label}${w ? ` 预计${w} 恢复` : ' 冷却中'}`;
    })
    .join('；');
  return `当前可用大脑额度均在冷却中${earliestWhen ? `，预计最快${earliestWhen} 恢复` : '，请稍后再试'}${perBrain ? `（${perBrain}）` : ''}。发「大脑」或「额度」可查看各脑恢复时间。`;
}

export function formatTurnErrorReply(err, {
  botName = '小助理',
  userNickname = '主人',
  rawConfig = {},
  timeoutMs = Number(process.env.ROUTINE_AGENT_TIMEOUT_MS) || 60 * 60_000,
  isBackground = false,
} = {}) {
  if (!isBackground) {
    if (err?.agentFailure === 'auth') return agentLoginNotice(botName);
    if (err?.allBrainsExhausted) return allBrainsExhaustedNotice(err);
    if (err?.agentFailure === 'agy_quota') return agyQuotaNotice(err.agyQuota, rawConfig);
    if (err?.agentFailure === 'quota') return brainQuotaNotice(inferQuotaBrainId(err), err.quota, rawConfig);
    if (err?.agentFailure === 'model') return modelUnavailableNotice(err.chosenModel?.name || '选的模型');
    return withModelHint(
      err?.agentFailure === 'timeout' ? timeoutNotice(userNickname, timeoutMs) : formatFriendlyError(err, botName, userNickname),
      err
    );
  }
  const prefix = '🔔 【后台任务执行提醒】\n';
  if (err?.agentFailure === 'auth') return `${prefix}${userNickname}，${agentLoginNotice(botName)}`;
  if (err?.allBrainsExhausted) return `${prefix}${allBrainsExhaustedNotice(err)}`;
  if (err?.agentFailure === 'agy_quota') return `${prefix}${agyQuotaNotice(err.agyQuota, rawConfig)}`;
  if (err?.agentFailure === 'quota') return `${prefix}${brainQuotaNotice(inferQuotaBrainId(err), err.quota, rawConfig)}`;
  if (err?.agentFailure === 'model') return `${prefix}${modelUnavailableNotice(err.chosenModel?.name || '选的模型')}`;
  return withModelHint(
    err?.agentFailure === 'timeout'
      ? `${prefix}${timeoutNotice(userNickname, timeoutMs)}`
      : `${prefix}${formatFriendlyError(err, botName, userNickname)}`,
    err
  );
}

export async function quotaCommandReply(st, rawConfig = {}, { botRoot = process.cwd(), env = process.env } = {}) {
  const defBrain = defaultBrainId(rawConfig);
  const agyEnabled = isBrainAllowed('agy', rawConfig);
  const codexEnabled = isBrainAllowed('codex', rawConfig);
  const claudeEnabled = isBrainAllowed('claude', rawConfig);
  const geminiEnabled = isBrainAllowed('gemini', rawConfig);
  const codexExe = getCodexExe(env);
  const codexHome = getCodexHome(botRoot, env);
  const agyExe = env?.CLAWBOT_AGY_EXE || 'agy';

  const [agy, codex, claude, gemini] = await Promise.all([
    agyEnabled ? readAgyUsage({ exe: agyExe, cwd: botRoot, env }) : null,
    codexEnabled ? readCodexLimits({ exe: codexExe, cwd: botRoot, env: { ...env, CODEX_HOME: codexHome } }) : null,
    claudeEnabled ? readClaudeQuota({ botRoot, env }) : null,
    geminiEnabled ? readGeminiQuota({ botRoot, env }) : null,
  ]);

  let agyHit = null;
  if (agyEnabled) {
    try { agyHit = readStateAt('agy_quota', botRoot); } catch {}
  }
  const codexRecorded = codexEnabled && !codex?.ok
    ? codexQuotaReport(st?.mode, botRoot).split('\n').slice(0, -1).join('\n')
    : '';
  const rawMode = typeof st?.mode === 'string' ? st.mode.trim().toLowerCase() : '';
  const activeMode = rawMode && isBrainAllowed(rawMode, rawConfig) ? rawMode : defBrain;

  return quotaReportText({
    agy,
    agyEnabled,
    codex,
    codexEnabled,
    codexRecorded,
    claude,
    claudeEnabled,
    gemini,
    geminiEnabled,
    agyHit,
    defaultBrain: defBrain,
    mode: activeMode,
    when: bjWhen,
  });
}

export async function brainCommandReply(cmd, pick, rawConfig = {}, { botRoot = process.cwd(), env = process.env } = {}) {
  const now = Date.now();
  const st = readStateAt('brain', botRoot);
  const allowed = allowedBrains(rawConfig);
  const defBrain = defaultBrainId(rawConfig);
  const agyEnabled = isBrainAllowed('agy', rawConfig);
  const codexEnabled = isBrainAllowed('codex', rawConfig);
  const claudeEnabled = isBrainAllowed('claude', rawConfig);
  const geminiEnabled = isBrainAllowed('gemini', rawConfig);
  const rawMode = typeof st.mode === 'string' ? st.mode.trim().toLowerCase() : '';
  const activeBrain = rawMode && isBrainAllowed(rawMode, rawConfig) ? rawMode : defBrain;

  const chosen = chosenModel(st);
  const gptChosen = chosenCodexModel(st);
  const gptEffort = chosenEffort(st);
  const claudeChosen = chosenClaudeModel(st);
  const claudeEffort = chosenClaudeEffort(st);
  const geminiChosen = chosenGeminiModel(st);
  const defaultName = accountDefaultModel(env?.HOME);
  const codexHome = getCodexHome(botRoot, env);
  const codexExe = getCodexExe(env);
  const codexCfg = codexConfig(codexHome);
  const codexCatalog = () => listCodexModels({ exe: codexExe, cwd: botRoot, env: { ...env, CODEX_HOME: codexHome } });

  if (pick && !pick.item) {
    console.log(`[菜单] 回了 ${pick.n}，菜单里没有这一项`);
    return `菜单里没有 ${pick.n}，回 1–${pick.menu.items.length} 里的数字（不换了就说别的）。`;
  }
  if (pick) writeStateAt('brain', { menu: null }, botRoot);

  const codexBlocked = () => {
    if (!codexEnabled) return NO_CODEX_MESSAGE;
    const empty = codexQuotaExhausted(botRoot);
    if (!empty) return '';
    console.log('[切换大脑] GPT 额度用完了，没切');
    return `GPT 的额度用完了，${bjWhen(empty.resets_at)} 恢复，先接着用默认的大脑。`;
  };

  const toCodex = () => {
    const blocked = codexBlocked();
    if (blocked) return blocked;
    writeStateAt('brain', { mode: 'codex', changed_at: now, last_used_at: now }, botRoot);
    console.log('[切换大脑] GPT（Codex）');
    if (defBrain === 'codex') {
      return '好，换回来了，接下来用默认的大脑（GPT）回答。';
    }
    return '好，接下来用 GPT 回答（说「切回来」换回）。';
  };

  const toClaude = () => {
    if (!claudeEnabled) return NO_CLAUDE_MESSAGE;
    writeStateAt('brain', { mode: 'claude', changed_at: now, last_used_at: now }, botRoot);
    console.log('[切换大脑] Claude');
    if (defBrain === 'claude') {
      return `好，换回来了，接下来用默认的大脑（Claude）回答${claudeChosen ? `（模型：${claudeChosen.name}）` : ''}。`;
    }
    return '好，接下来用 Claude 回答（说「切回来」换回）。';
  };

  const toGemini = () => {
    if (!geminiEnabled) return NO_GEMINI_MESSAGE;
    writeStateAt('brain', { mode: 'gemini', changed_at: now, last_used_at: now }, botRoot);
    console.log('[切换大脑] Gemini');
    if (defBrain === 'gemini') {
      return `好，换回来了，接下来用默认的大脑（Gemini）回答${geminiChosen ? `（模型：${geminiChosen.name}）` : ''}。`;
    }
    return '好，接下来用 Gemini 回答（说「切回来」换回）。';
  };

  const toAgy = () => {
    if (!agyEnabled) return NO_AGY_MESSAGE;
    writeStateAt('brain', { mode: 'agy', changed_at: now }, botRoot);
    console.log('[切换大脑] Antigravity');
    if (defBrain === 'agy') {
      return `好，换回来了，接下来用默认的大脑回答${chosen ? `（模型：${chosen.name}）` : ''}。`;
    }
    return '好，接下来用 Antigravity 回答（说「切回来」换回）。';
  };

  const switchToBrain = (brainId) => {
    if (brainId === 'codex') return toCodex();
    if (brainId === 'claude') return toClaude();
    if (brainId === 'gemini') return toGemini();
    if (brainId === 'agy') return toAgy();
    return `不认识大脑「${brainId}」。`;
  };

  const usingCodex = activeBrain === 'codex';
  const usingClaude = activeBrain === 'claude';
  const usingGemini = activeBrain === 'gemini';
  const leftOtherForAgy = usingCodex
    ? '也从 GPT 切回了 Antigravity。'
    : (usingClaude ? '也从 Claude 切到了 Antigravity。' : (usingGemini ? '也从 Gemini 切到了 Antigravity。' : ''));
  const joinedCodex = usingCodex ? '' : '也切到了 GPT。';
  const joinedClaude = usingClaude ? '' : '也切到了 Claude。';
  const joinedGemini = usingGemini ? '' : '也切到了 Gemini。';

  if (pick?.menu.kind === 'brain') return switchToBrain(pick.item.brain);

  if (pick?.menu.kind === 'gemini_model') {
    if (!geminiEnabled) return NO_GEMINI_MESSAGE;
    const item = pick.item;
    writeStateAt('brain', {
      mode: 'gemini',
      changed_at: now,
      last_used_at: now,
      gemini_model: item.reset ? null : item.id,
      gemini_model_name: item.reset ? null : item.name,
    }, botRoot);
    console.log(`[切换 Gemini 模型] ${item.reset ? '恢复默认' : item.id}`);
    const what = item.reset
      ? `已恢复 Gemini 的默认模型${pick.menu.default_name ? `（${pick.menu.default_name}）` : ''}`
      : `已切换到 ${pick.n}. ${item.name}`;
    return `${what}，下一条消息生效。${joinedGemini}`;
  }

  if (pick?.menu.kind === 'claude_effort' || pick?.menu.kind === 'claude_model') {
    if (!claudeEnabled) return NO_CLAUDE_MESSAGE;
    if (pick.menu.kind === 'claude_effort') {
      const e = pick.item.effort;
      writeStateAt('brain', {
        mode: 'claude',
        changed_at: now,
        last_used_at: now,
        claude_effort: e,
      }, botRoot);
      console.log(`[切换 Claude 推理强度] ${e}`);
      return `Claude 的推理强度改成「${effortName(e)}」，下一条消息生效。${joinedClaude}`;
    }
    const item = pick.item;
    writeStateAt('brain', {
      mode: 'claude',
      changed_at: now,
      last_used_at: now,
      claude_model: item.reset ? null : item.id,
      claude_model_name: item.reset ? null : item.name,
    }, botRoot);
    console.log(`[切换 Claude 模型] ${item.reset ? '恢复默认' : item.id}`);
    const what = item.reset
      ? `已恢复 Claude 的默认模型${pick.menu.default_name ? `（${pick.menu.default_name}）` : ''}`
      : `已切换到 ${pick.n}. ${item.name}`;
    return `${what}，下一条消息生效。${joinedClaude}`;
  }

  if (pick?.menu.kind === 'effort' || pick?.menu.kind === 'gpt_model') {
    const blocked = codexBlocked();
    if (blocked) return blocked;
    if (pick.menu.kind === 'effort') {
      const e = pick.item.effort;
      writeStateAt('brain', { mode: 'codex', changed_at: now, last_used_at: now, gpt_effort: e === pick.menu.default_effort ? null : e }, botRoot);
      console.log(`[切换推理强度] ${e}`);
      return `GPT 的推理强度改成「${effortName(e)}」，下一条消息生效。${joinedCodex}`;
    }
    const item = pick.item;
    const levels = Array.isArray(item.levels) ? item.levels : [];
    const dropEffort = Boolean(gptEffort && levels.length && !levels.includes(gptEffort));
    writeStateAt('brain', {
      mode: 'codex',
      changed_at: now,
      last_used_at: now,
      gpt_model: item.reset ? null : item.id,
      gpt_model_name: item.reset ? null : item.name,
      ...(dropEffort ? { gpt_effort: null } : {}),
    }, botRoot);
    console.log(`[切换 GPT 模型] ${item.reset ? '恢复默认' : item.id}`);
    const what = item.reset ? `已恢复 GPT 的默认模型${pick.menu.default_name ? `（${pick.menu.default_name}）` : ''}` : `已切换到 ${pick.n}. ${item.name}`;
    const fallback = codexCfg.effort || item.defaultLevel;
    const effortNote = dropEffort ? `这个模型没有「${effortName(gptEffort)}」这一档，推理强度回到默认${fallback ? `的「${effortName(fallback)}」` : ''}。` : '';
    return `${what}，下一条消息生效。${joinedCodex}${effortNote}`;
  }

  if (pick) {
    if (!agyEnabled) return NO_AGY_MESSAGE;
    if (pick.item.reset) {
      writeStateAt('brain', { mode: 'agy', changed_at: now, agy_model: null, agy_model_name: null }, botRoot);
      console.log('[切换模型] Antigravity 恢复默认');
      return `已恢复默认模型${defaultName ? `（${defaultName}）` : ''}，下一条消息生效。${leftOtherForAgy}`;
    }
    writeStateAt('brain', { mode: 'agy', changed_at: now, agy_model: pick.item.id, agy_model_name: pick.item.name }, botRoot);
    console.log(`[切换模型] ${pick.item.id}`);
    return `已切换到 ${pick.n}. ${pick.item.name}，下一条消息生效。${leftOtherForAgy}`;
  }

  if (cmd.kind === 'on') return toCodex();
  if (cmd.kind === 'off' || cmd.kind === 'back_default') return switchToBrain(defBrain);
  if (cmd.kind === 'switch') return switchToBrain(cmd.brain);

  if (cmd.kind === 'reset') {
    writeStateAt('brain', {
      mode: defBrain,
      changed_at: now,
      agy_model: null,
      agy_model_name: null,
      gpt_model: null,
      gpt_model_name: null,
      gpt_effort: null,
      claude_model: null,
      claude_model_name: null,
      claude_effort: null,
      gemini_model: null,
      gemini_model_name: null,
    }, botRoot);
    console.log('[切换大脑] 大脑和模型都恢复默认');
    if (defBrain === 'gemini') {
      return '好，大脑和模型都恢复默认了：接下来用 Gemini 默认模型回答。';
    }
    if (defBrain === 'claude') {
      return '好，大脑和模型都恢复默认了：接下来用 Claude 默认模型回答。';
    }
    if (defBrain === 'codex') {
      return '好，大脑和模型都恢复默认了：接下来用 GPT 默认模型回答。';
    }
    const gptToo = gptChosen || gptEffort ? 'GPT 的模型和推理强度也恢复默认了。' : '';
    const claudeToo = claudeChosen || claudeEffort ? 'Claude 的模型和推理强度也恢复默认了。' : '';
    const geminiToo = geminiChosen ? 'Gemini 的模型也恢复默认了。' : '';
    return `好，大脑和模型都恢复默认了：接下来用 Antigravity、账号设置里的模型${defaultName ? `（${defaultName}）` : ''}回答。${gptToo}${claudeToo}${geminiToo}`;
  }

  if (cmd.kind === 'quota') return quotaCommandReply(st, rawConfig, { botRoot, env });

  if (cmd.kind === 'brain_menu') {
    writeStateAt('brain', { menu: { kind: 'brain', at: now, items: brainMenuItems(allowed) } }, botRoot);
    const agyHealth = agyEnabled ? formatBrainHealthNote('agy', botRoot, now) : '';
    const baseModelName = chosen ? chosen.name : defaultName ? `${defaultName}，账号默认` : '账号默认';
    const modelName = agyHealth ? `${baseModelName}；${agyHealth}` : baseModelName;
    const [codexCat, claudeCat, geminiCat] = await Promise.all([
      codexEnabled && !gptChosen ? codexCatalog() : null,
      claudeEnabled && (!claudeChosen || !claudeEffort) ? listClaudeModels({ botRoot, env }) : null,
      geminiEnabled && !geminiChosen ? listGeminiModels({ botRoot, env }) : null,
    ]);
    let codexNote = '';
    if (codexEnabled) {
      const def = codexCat?.ok ? codexDefaultModel(codexCat.models, codexCfg) : null;
      const eff = gptEffort || codexDefaultEffort(def, codexCfg);
      codexNote = [
        `模型：${gptChosen ? gptChosen.name : def ? `${def.name}，默认` : '默认'}`,
        eff ? `推理：${effortName(eff)}${gptEffort ? '' : '，默认'}` : '',
        formatBrainHealthNote('codex', botRoot, now),
      ].filter(Boolean).join('；');
    }
    let claudeNote = '';
    if (claudeEnabled) {
      const def = claudeCat?.defaultModel || null;
      const eff = claudeEffort || claudeCat?.defaultEffort || '';
      claudeNote = [
        `模型：${claudeChosen ? claudeChosen.name : def ? `${def.name}，默认` : '默认'}`,
        eff ? `推理：${effortName(eff)}${claudeEffort ? '' : '，默认'}` : '',
        formatBrainHealthNote('claude', botRoot, now),
      ].filter(Boolean).join('；');
    }
    let geminiNote = '';
    if (geminiEnabled) {
      const def = geminiCat?.defaultModel || null;
      geminiNote = [
        `模型：${geminiChosen ? geminiChosen.name : def ? `${def.name}，默认` : '默认'}`,
        formatBrainHealthNote('gemini', botRoot, now),
      ].filter(Boolean).join('；');
    }
    const baseMenu = brainMenuText({
      mode: activeBrain,
      allowed,
      defaultBrain: defBrain,
      codexEnabled,
      codexNote,
      claudeNote,
      geminiNote,
      modelName,
    });
    const candidates = selectCandidateBrains({
      preferredBrain: activeBrain,
      defaultBrain: defBrain,
      allowedBrains: allowed,
      botRoot,
      now,
    });
    const activeQuotaState = getBrainQuotaState(activeBrain, botRoot, now);
    let failoverBanner = '';
    if (activeQuotaState.blocked) {
      const recoverMs = activeQuotaState.resetsAt && activeQuotaState.resetsAt > now
        ? activeQuotaState.resetsAt
        : activeQuotaState.untilMs;
      const recoverWhen = recoverMs ? bjWhen(recoverMs / 1000) : '';
      if (candidates.allBlocked) {
        const earliestWhen = candidates.earliestResetAt ? bjWhen(candidates.earliestResetAt / 1000) : recoverWhen;
        failoverBanner = `⚠️ 当前全部可用大脑均处于额度冷却期${earliestWhen ? `，预计最快${earliestWhen} 恢复` : ''}。`;
      } else if (candidates.preSkipped && candidates[0] && candidates[0] !== activeBrain) {
        const fromLabel = FAILOVER_BRAIN_NAMES[activeBrain] || BRAIN_LABELS[activeBrain] || activeBrain;
        const toLabel = FAILOVER_BRAIN_NAMES[candidates[0]] || BRAIN_LABELS[candidates[0]] || candidates[0];
        failoverBanner = `🔄 自动容灾生效中：首选 ${fromLabel} 额度冷却中，当前消息暂由 ${toLabel} 接管${recoverWhen ? `，预计${recoverWhen} 自动切回` : ''}。`;
      }
    }
    console.log('[大脑菜单] 已发');
    if (!failoverBanner) return baseMenu;
    const menuLines = baseMenu.split('\n');
    menuLines.splice(Math.max(1, menuLines.length - 1), 0, failoverBanner);
    return menuLines.join('\n');
  }

  const wantsGeminiMenu = cmd.kind === 'gemini_model_menu'
    || (cmd.kind === 'model_menu' && activeBrain === 'gemini');

  if (wantsGeminiMenu) {
    if (!geminiEnabled) return NO_GEMINI_MESSAGE;
    const cat = await listGeminiModels({ botRoot, env });
    const def = cat.defaultModel;
    writeStateAt('brain', {
      menu: {
        kind: 'gemini_model',
        at: now,
        items: geminiModelMenuItems(cat.models),
        default_name: def?.name || '',
      },
    }, botRoot);
    console.log(`[Gemini 模型菜单] 已发：${cat.models.length} 个`);
    return geminiModelMenuText({ models: cat.models, chosen: geminiChosen, def });
  }

  const wantsClaudeMenu = cmd.kind === 'claude_model_menu'
    || cmd.kind === 'claude_effort_menu'
    || (cmd.kind === 'model_menu' && activeBrain === 'claude')
    || (cmd.kind === 'effort_menu' && (activeBrain === 'claude' || (!codexEnabled && claudeEnabled)));

  if (wantsClaudeMenu) {
    if (!claudeEnabled) return NO_CLAUDE_MESSAGE;
    const cat = await listClaudeModels({ botRoot, env });
    const def = cat.defaultModel;
    if (cmd.kind === 'claude_effort_menu' || cmd.kind === 'effort_menu') {
      const levels = [...CLAUDE_EFFORT_LEVELS];
      writeStateAt('brain', {
        menu: {
          kind: 'claude_effort',
          at: now,
          items: effortMenuItems(levels),
          default_effort: cat.defaultEffort,
        },
      }, botRoot);
      console.log(`[Claude 推理菜单] 已发：${levels.length} 档`);
      return claudeEffortMenuText({
        levels,
        chosen: claudeEffort,
        defaultEffort: cat.defaultEffort,
        modelName: claudeChosen?.name || def?.name || '',
      });
    }
    writeStateAt('brain', {
      menu: {
        kind: 'claude_model',
        at: now,
        items: claudeModelMenuItems(cat.models, def),
        default_name: def?.name || '',
      },
    }, botRoot);
    console.log(`[Claude 模型菜单] 已发：${cat.models.length} 个`);
    return claudeModelMenuText({ models: cat.models, chosen: claudeChosen, def });
  }

  const wantsCodexMenu = cmd.kind === 'gpt_model_menu'
    || cmd.kind === 'gpt_effort_menu'
    || cmd.kind === 'effort_menu'
    || (cmd.kind === 'model_menu' && activeBrain === 'codex');

  if (wantsCodexMenu) {
    if (!codexEnabled) return NO_CODEX_MESSAGE;
    const cat = await codexCatalog();
    if (!cat.ok) {
      writeStateAt('brain', { menu: null }, botRoot);
      console.warn(`[GPT 菜单] 没拿到模型目录：Codex ${cat.why}${cat.detail ? `（${cat.detail}）` : ''}`);
      return `暂时拿不到 GPT 的模型目录（Codex ${cat.why}），过一会儿再试。`;
    }
    const def = codexDefaultModel(cat.models, codexCfg);
    if (cmd.kind === 'effort_menu' || cmd.kind === 'gpt_effort_menu') {
      const cur = (gptChosen && cat.models.find((m) => m.id === gptChosen.id)) || def;
      const levels = cur?.levels?.length ? cur.levels : ['low', 'medium', 'high', 'xhigh', 'max'];
      const defaultEffort = codexDefaultEffort(cur, codexCfg);
      writeStateAt('brain', { menu: { kind: 'effort', at: now, items: effortMenuItems(levels), default_effort: defaultEffort } }, botRoot);
      console.log(`[推理菜单] 已发：${levels.length} 档`);
      return effortMenuText({ levels, chosen: gptEffort, defaultEffort, modelName: cur?.name || gptChosen?.name || '' });
    }
    writeStateAt('brain', { menu: { kind: 'gpt_model', at: now, items: codexModelMenuItems(cat.models, def), default_name: def?.name || '' } }, botRoot);
    console.log(`[GPT 模型菜单] 已发：${cat.models.length} 个`);
    return codexModelMenuText({ models: cat.models, chosen: gptChosen, def });
  }

  if (!agyEnabled) return NO_AGY_MESSAGE;
  const agyExe = env?.CLAWBOT_AGY_EXE || 'agy';
  const res = await listAgyModels({ cwd: botRoot, env, exe: agyExe });
  if (!res.ok) {
    writeStateAt('brain', { menu: null }, botRoot);
    console.warn(`[模型菜单] 没拿到模型列表：agy ${res.why}${res.detail ? `（${res.detail}）` : ''}`);
    return `暂时拿不到模型列表（agy ${res.why}），过一会儿再试。现在用的是${chosen ? `「${chosen.name}」` : `账号默认的模型${defaultName ? `「${defaultName}」` : ''}`}。`;
  }
  writeStateAt('brain', { menu: { kind: 'model', at: now, items: modelMenuItems(res.models) } }, botRoot);
  console.log(`[模型菜单] 已发：${res.models.length} 个${res.hidden ? `（另有 ${res.hidden} 个 Claude 不列）` : ''}`);
  return modelMenuText({ models: res.models, chosen, defaultName });
}

function listPendingAt(botRoot = process.cwd()) {
  if (path.resolve(botRoot) === path.resolve(process.cwd())) return listPending();
  try {
    return fs.readdirSync(path.join(botRoot, 'data', 'inbox', 'pending')).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

export async function checkCodexIdle({
  botRoot = process.cwd(),
  codexBusy = codexActiveCount(),
  hasInFlight = false,
  pushRateLimiter = null,
  appendLog = () => {},
} = {}) {
  let rawConfig;
  let config;
  try {
    rawConfig = readRawBotConfig(botRoot);
    const customCfg = path.resolve(botRoot) === path.resolve(process.cwd()) ? null : path.join(botRoot, 'config.json');
    config = loadConfig(customCfg);
  } catch {
    return false;
  }
  if (!isBrainAllowed('codex', rawConfig)) return false;
  const minutes = Number(rawConfig.codex_idle_minutes ?? process.env.ROUTINE_CODEX_IDLE_MINUTES ?? 30);
  if (!(minutes > 0)) return false;
  const st = readStateAt('brain', botRoot);
  if (st.mode !== 'codex') return false;
  if (codexBusy > 0 || hasInFlight || listPendingAt(botRoot).length > 0) return false;
  const now = Date.now();
  const quotaState = getBrainQuotaState('codex', botRoot, now);
  if (quotaState.blocked) return false;
  const last = Math.max(Number(st.last_used_at) || 0, Number(st.changed_at) || 0);
  const rawQuota = readStateAt('codex_quota', botRoot);
  const exhaustedWindowResets = [rawQuota?.secondary, rawQuota?.primary]
    .filter((w) => w && Math.round(Number(w.used_percent ?? w.usedPercent) || 0) >= 100)
    .map((w) => {
      const r = Number(w.resets_at ?? w.resetsAt) || 0;
      return r > 0 && r < 1e11 ? Math.round(r * 1000) : Math.round(r);
    })
    .filter((ms) => ms > 0 && ms <= now);
  const topResetRaw = Number(rawQuota?.resets_at) || 0;
  const topResetMs = topResetRaw > 0 && topResetRaw < 1e11 ? Math.round(topResetRaw * 1000) : Math.round(topResetRaw);
  const fallbackHitExpiry = !topResetMs && quotaState.hitAt ? quotaState.hitAt + 15 * 60_000 : 0;
  const quotaResetAt = Math.max(
    topResetMs <= now ? topResetMs : 0,
    fallbackHitExpiry <= now ? fallbackHitExpiry : 0,
    ...exhaustedWindowResets
  );
  const effectiveLast = Math.max(last, quotaResetAt <= now ? quotaResetAt : 0);
  if (now - effectiveLast < minutes * 60_000) return false;
  writeStateAt('brain', { mode: defaultBrainId(rawConfig), changed_at: now, auto_off_at: now }, botRoot);
  const span = minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
  const text = `好一阵（${span}）没用 GPT 了，已经自动切回默认大脑，省点 GPT 额度。要接着用就说「切到 GPT」。`;
  console.log(`[切换大脑] ${span}没用 GPT，自动切回默认大脑`);
  appendLog(`AI回复(系统): ${text}`);
  const to = config.authorized_user_id;
  const token = readStateAt('forwarder', botRoot).last_context_token;
  if (!to || !token) return true;
  try {
    if (pushRateLimiter) await pushRateLimiter.acquirePermission();
    await sendWechatReply(to, token, text, config);
  } catch (err) {
    console.warn('[切换大脑] 自动切回的提醒没发出去:', err.message);
  }
  return true;
}

export async function handleCredentialTurn({ task, config, botRoot = process.cwd(), appendLog = () => {} }) {
  const { from_user_id, message_text, context_token } = task;
  const credential = parseCredentialCommand(message_text);
  if (!credential) return false;
  appendLog(`微信接收 (${from_user_id}): 设置凭证 ${credential.label}（内容不记录）`);
  let reply;
  if (!credential.skill || !credential.value) {
    reply = `${credential.skill || !credential.label ? '' : `不认识「${credential.label}」。`}${credentialHelp()}`;
  } else {
    try {
      saveSkillCredential(botRoot, credential);
      reply = `已保存${credential.label}的凭证（只有${config.bot_name || '我'}自己能读，这条消息的内容不会记进聊天记录）。`
        + (isInstalled(botRoot, credential.skill) ? '' : `${credential.label}技能还没装，要用的话跟我说一声"装上${credential.label}技能"。`);
    } catch (err) {
      reply = `凭证没有保存：${err.message}`;
    }
  }
  console.log(`[设置凭证] ${credential.skill || '不认识的技能'}：${reply.startsWith('已保存') ? '已保存' : '没保存'}`);
  if (context_token) await sendWechatReply(from_user_id, context_token, reply, config);
  return true;
}

export async function handleSystemCommandTurn({
  task,
  config,
  rawConfig,
  botRoot = process.cwd(),
  memoryReview = false,
  managed = false,
  requestWaitMs = 20_000,
  coolingSeconds = 0,
  backgroundTasks = new Map(),
  appendLog = () => {},
}) {
  const { from_user_id, message_text, context_token } = task;
  if (UPGRADE_COMMAND.test(message_text)) {
    const upgradeNotice = '⚙️ 微信里的一键升级已经关闭。需要更新时，请在服务器上更新代码后重启服务。';
    if (from_user_id && context_token) await sendWechatReply(from_user_id, context_token, upgradeNotice, config);
    console.log('[升级指令] 微信一键升级已关闭，已提示用户。');
    return true;
  }

  const botsDir = path.dirname(botRoot);
  let proposalCommand = parseProposalCommand(message_text);
  let proposalTargetBot = null;
  if (proposalCommand?.botHint) {
    const effRaw = rawConfig || readRawBotConfig(botRoot);
    if (isAdminBot(botRoot, effRaw)) {
      proposalTargetBot = resolveBotName(proposalCommand.botHint, botsDir, config, { botRoot, rawConfig: effRaw, managed });
      if (!proposalTargetBot) proposalCommand = null;
    } else {
      const want = String(proposalCommand.botHint || '').trim().toLowerCase();
      const self = path.basename(botRoot);
      const selfNames = new Set(
        [self, config?.bot_name, effRaw?.bot_name]
          .map((x) => String(x || '').trim().toLowerCase())
          .filter(Boolean)
      );
      if (!selfNames.has(want) && !findBotByName(proposalCommand.botHint, { botsDir })) {
        proposalCommand = null;
      }
      proposalTargetBot = null;
    }
  }

  if (proposalCommand) {
    const effRaw = rawConfig || readRawBotConfig(botRoot);
    if (!isAdminBot(botRoot, effRaw)) {
      const denied = '⚠️ 当前实例为普通用户角色，提案查看与审批仅限管理员实例操作。';
      if (from_user_id && context_token) await sendWechatReply(from_user_id, context_token, denied, config);
      appendLog(`AI回复(提案): ${denied}`);
      return true;
    }
    if (managed) {
      const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const file = path.join(botRoot, 'data', 'requests', `${id}.json`);
      try {
        cleanOldRequests(botRoot);
        writeJsonAtomic(file, {
          id,
          type: 'proposal',
          action: proposalCommand.type,
          index: proposalCommand.index ?? null,
          bot: proposalTargetBot,
          from_user_id,
          context_token,
          at: Date.now(),
        });
        console.log(`[管理指令] 提案 ${proposalCommand.type}${proposalCommand.index ? ` #${proposalCommand.index}` : ''}：已交给管理服务`);
        setTimeout(() => {
          if (!fs.existsSync(file)) return;
          fs.rmSync(file, { force: true });
          sendWechatReply(from_user_id, context_token, '这条指令暂时没人处理（管理服务没在运行），管理员会收到告警。稍后再发一次试试。', config)
            .catch((err) => console.error('[回复管理指令失败]:', err.message));
        }, requestWaitMs).unref();
      } catch (err) {
        console.error('[管理指令转交失败]:', err.message);
        if (from_user_id && context_token) {
          await sendWechatReply(from_user_id, context_token, '这条指令没有转交成功，原因记在日志里了，稍后再试一次。', config);
        }
      }
      return true;
    }
    let reply;
    try {
      const targetRoot = proposalTargetBot ? path.join(botsDir, proposalTargetBot) : botRoot;
      reply = handleProposalCommand(proposalCommand, {
        botRoot: targetRoot,
        rawConfig: effRaw,
        now: Date.now(),
      });
      console.log(`[提案命令] ${proposalCommand.type}${proposalCommand.index ? ` #${proposalCommand.index}` : ''}：已处理`);
    } catch (err) {
      console.error('[提案命令失败]:', err.message);
      reply = `提案命令执行失败：${err.message}`;
    }
    if (reply) {
      if (from_user_id && context_token) await sendWechatReply(from_user_id, context_token, reply, config);
      appendLog(`AI回复(提案): ${reply}`);
      return true;
    }
  }
  const effRawForMem = rawConfig || readRawBotConfig(botRoot);
  const defaultDigestStyle = (memoryReview || (managed && isAdminBot(botRoot, effRawForMem))) ? 'numbered' : 'plain';
  const numbered = (config.digest_style || defaultDigestStyle) !== 'plain';
  let memoryCommand = (memoryReview || managed) && numbered ? parseMemoryCommand(message_text) : null;
  let showBot = null;
  if (memoryCommand?.name) {
    showBot = resolveBotName(memoryCommand.name, botsDir, config, { botRoot, rawConfig: effRawForMem, managed });
    if (!showBot) memoryCommand = null;
  } else if (memoryCommand?.type === 'show') {
    showBot = path.basename(botRoot);
  }

  if (memoryCommand && managed) {
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const file = path.join(botRoot, 'data', 'requests', `${id}.json`);
    try {
      cleanOldRequests(botRoot);
      writeJsonAtomic(file, {
        id,
        type: memoryCommand.type,
        bot: showBot,
        ...(memoryCommand.full ? { full: true } : {}),
        items: memoryCommand.items,
        scope: memoryCommand.scope,
        from_user_id,
        context_token,
        at: Date.now(),
      });
      console.log(`[管理指令] ${memoryCommand.type === 'show' ? '查看改动' : '撤销'}：已交给管理服务`);
      setTimeout(() => {
        if (!fs.existsSync(file)) return;
        fs.rmSync(file, { force: true });
        sendWechatReply(from_user_id, context_token, '这条指令暂时没人处理（管理服务没在运行），管理员会收到告警。稍后再发一次试试。', config)
          .catch((err) => console.error('[回复管理指令失败]:', err.message));
      }, requestWaitMs).unref();
    } catch (err) {
      console.error('[管理指令转交失败]:', err.message);
      if (from_user_id && context_token) {
        await sendWechatReply(from_user_id, context_token, '这条指令没有转交成功，原因记在日志里了，稍后再试一次。', config);
      }
    }
    return true;
  }

  if (memoryCommand) {
    let reply;
    try {
      reply = memoryCommand.type === 'show'
        ? showChanges({ botsDir, bot: showBot, full: Boolean(memoryCommand.full) })
        : undoItems(memoryCommand.items, { botsDir, scope: memoryCommand.scope });
      console.log(`[记忆命令] ${memoryCommand.type === 'show' ? '查看改动' : '撤销'}：已处理`);
    } catch (err) {
      console.error('[记忆命令失败]:', err.message);
      reply = '这条记忆命令没有执行成功，原因记在日志里了，稍后再试一次。';
    }
    if (from_user_id && context_token) await sendWechatReply(from_user_id, context_token, reply, config);
    return true;
  }

  const hasBackground = backgroundTasks.size > 0;
  if ((hasBackground || coolingSeconds > 0) && STATUS_QUESTION.test(message_text.trim())) {
    const userNickname = config.user_nickname || '主人';
    const botName = config.bot_name || '小助理';
    let statusReply;
    if (coolingSeconds > 5) {
      statusReply = `${userNickname}，在的在的！刚才发送较快触发了微信防频控保护，正在安全冷却中（预计还需 ${coolingSeconds} 秒），解冻后结果马上给您送达～`;
    } else if (hasBackground) {
      const minutes = Math.max(1, Math.round((Date.now() - Math.min(...backgroundTasks.values())) / 60000));
      const status = backgroundTasks.size > 1
        ? `还有 ${backgroundTasks.size} 个任务在后台全力整理中，最早的那个已经进行约 ${minutes} 分钟了`
        : `刚才那个任务还在后台全力整理中，已经进行约 ${minutes} 分钟了`;
      statusReply = `${userNickname}，在的在的！${status}，好了【${botName}】马上发您～`;
    } else {
      statusReply = `${userNickname}，在的在的！【${botName}】时刻在线，随时准备为您效劳～`;
    }
    console.log('[状态询问]: 直接温和回复当前状态，不调用智能体');
    if (from_user_id && context_token) await sendWechatReply(from_user_id, context_token, statusReply, config);
    appendLog(`AI回复(状态): ${statusReply}`);
    return true;
  }

  return false;
}
