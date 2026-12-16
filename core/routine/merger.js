import fs from 'node:fs';
import path from 'node:path';
import { sendWechatTyping, loadConfig, loadRuntimeState } from '../wechat_reply.js';
import { hasMediaDownloading } from '../inbox.js';
import { parseCredentialCommand } from '../skills.js';
import { parseMemoryCommand } from '../memory_history.js';
import { menuPick } from '../brain_menu.js';

const MERGE_MAX_WAIT_MS = 20_000;
const MERGE_MAX_MESSAGES = 10;
const MERGE_MEDIA_DOWNLOAD_POLL_MS = 400;
const MERGE_MEDIA_DOWNLOAD_MAX_AGE_MS = 30_000;

export const RESET_COMMAND = /^\s*(\/reset|\/clear|\/new|新会话|重置会话|清除记忆)\s*$/i;
export const UPGRADE_COMMAND = /^\s*(\/upgrade|\/update|更新系统|系统更新|升级系统|检查更新|更新机器人|升级机器人|机器人更新)\s*$/i;
export const STATUS_QUESTION = /^(咋样了?|怎么样了?|好了吗|好了没有?|好了么|好没好|进度(呢|如何|怎么样)?|还没好吗?|还要多久|要多久|多久|完成了吗|完成了没|弄好了吗|弄好了没|搞定了吗|搞定了没|搞定没|还在弄吗|到哪了|到哪一步了|在吗|在不在|还在线吗|在线吗|人呢|还在吗|有在吗|你还在吗|人还在吗)[\s啊呀呢吧嘛哈～~。.!！?？…]*$/;
export const IMAGE_ONLY_PREFIX = '请查看并详细分析用户在微信发送的这张图片: ';

function parseBrainCommandLocal(text) {
  const raw = String(text || '').trim();
  const named = raw.replace(/^[@＠]?[^\s，,：:。.!！?？]{1,6}[，,：:\s]+/, '');
  for (const t of named === raw ? [raw] : [raw, named]) {
    const c = t.replace(/[\s。.!！~～?？]+$/u, '');
    if (/^(大脑|查大脑|看大脑|切换大脑)$/.test(c)) return { kind: 'brain_menu' };
    if (/^(模型|查模型|看模型|切模型|换模型|有哪些模型)$/.test(c)) return { kind: 'model_menu' };
    if (/^(查|看|切|换)?\s*(gpt|codex)\s*的?\s*模型$|^(gpt|codex)\s*有哪些模型$/i.test(c)) return { kind: 'gpt_model_menu' };
    if (/^(查|看|切|换)?\s*(agy|antigravity)\s*的?\s*模型$|^(agy|antigravity)\s*有哪些模型$/i.test(c)) return { kind: 'agy_model_menu' };
    if (/^(查|看|切|换|改)?\s*((gpt|codex)\s*的?\s*)?(推理(强度)?|思考强度)$/i.test(c)) return { kind: 'effort_menu' };
    if (/^(切回默认|恢复默认|恢复默认模型|用默认模型)$/.test(c)) return { kind: 'reset' };
    if (/^(((切到|切换到|换成|改用)\s*(gpt|codex)|(用|换|调用|切|切换|开)\s*gpt)(\s*模式)?|gpt\s*模式)$/i.test(c)) return { kind: 'on' };
    if (/^(切回来|切回去|换回来|退出\s*gpt(\s*模式)?|(用|换|切|切到|切换|切换到|换成|改用)\s*agy|用默认大脑)$/i.test(c)) return { kind: 'off' };
    if (/^(查(一下|下|看|询)?|看(一下|下)?)?\s*(我的?\s*)?((gpt|codex|agy|antigravity|大脑|两边|两个大脑)\s*的?\s*)?(额度|用量|余量|配额)(还剩多少|还有多少|剩多少|怎么样|多少|情况)?$/i.test(c)) return { kind: 'quota' };
    if (/^(用|让|请|叫|调用|切换到|切换|切到|切|换成|换|改用|开)?\s*gpt\s*[，,:：]?\s*\S/i.test(t)) return { kind: 'once' };
  }
  return null;
}

function isMenuPickLocal(text, botRoot = process.cwd()) {
  try {
    if (path.resolve(botRoot) === path.resolve(process.cwd())) {
      return Boolean(menuPick(text, loadRuntimeState('brain')));
    }
    const brainState = JSON.parse(fs.readFileSync(path.join(botRoot, 'data', 'state', 'brain.json'), 'utf-8'));
    return Boolean(menuPick(text, brainState));
  } catch {
    return false;
  }
}

export function isInstantMessage(text, { hasBackground = false, coolingSeconds = 0, botRoot = process.cwd() } = {}) {
  const t = String(text || '').trim();
  if (RESET_COMMAND.test(t) || UPGRADE_COMMAND.test(t)) return true;
  if (STATUS_QUESTION.test(t) && (hasBackground || coolingSeconds > 0)) return true;
  const cmd = parseBrainCommandLocal(t);
  if (cmd && cmd.kind !== 'once') return true;
  if (isMenuPickLocal(t, botRoot)) return true;
  try {
    if (parseCredentialCommand(t) || parseMemoryCommand(t)) return true;
  } catch {}
  return false;
}

export function isMediaOnly(text) {
  const t = String(text || '');
  return t.startsWith(IMAGE_ONLY_PREFIX) || t.replace(/\[已接收用户在微信发送的文件: [^\n]*\]/g, '').trim() === '';
}

export function peekPending(fileName, botRoot = process.cwd()) {
  const p = path.join(botRoot, 'data', 'inbox', 'pending', fileName);
  try {
    return { fileName, at: fs.statSync(p).mtimeMs, task: JSON.parse(fs.readFileSync(p, 'utf-8')) };
  } catch {
    return null;
  }
}

export function isQuickStatusMessage(fileName, { botRoot = process.cwd(), hasBackground = false, coolingSeconds = 0 } = {}) {
  if (!(hasBackground || coolingSeconds > 0)) return false;
  try {
    const task = JSON.parse(fs.readFileSync(path.join(botRoot, 'data', 'inbox', 'pending', fileName), 'utf-8'));
    return STATUS_QUESTION.test(String(task.message_text || '').trim());
  } catch {
    return false;
  }
}

function hasDownloadingForBot(fromUserId, maxAgeMs, botRoot) {
  if (path.resolve(botRoot) === path.resolve(process.cwd())) {
    return hasMediaDownloading(fromUserId, maxAgeMs);
  }
  const dir = path.join(botRoot, 'data', 'inbox', 'downloading');
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return false;
  }
  const now = Date.now();
  for (const f of entries) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(dir, f);
    try {
      const age = now - fs.statSync(p).mtimeMs;
      if (age > maxAgeMs) continue;
      const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (!fromUserId || data.from_user_id === fromUserId) return true;
    } catch {}
  }
  return false;
}

export function pickBatch(pending, { botRoot = process.cwd(), hasBackground = false, coolingSeconds = 0 } = {}) {
  const first = peekPending(pending[0], botRoot);
  if (!first || isInstantMessage(first.task.message_text, { hasBackground, coolingSeconds, botRoot })) {
    return { files: [pending[0]], waitMs: 0 };
  }
  const group = [first];
  for (const f of pending.slice(1, MERGE_MAX_MESSAGES)) {
    const item = peekPending(f, botRoot);
    if (!item || item.task.from_user_id !== first.task.from_user_id || isInstantMessage(item.task.message_text, { hasBackground, coolingSeconds, botRoot })) {
      break;
    }
    group.push(item);
  }
  const newest = group.reduce((a, b) => (b.at >= a.at ? b : a));
  const oldest = Math.min(...group.map((g) => g.at));
  const mergeMediaWaitMs = Number(process.env.ROUTINE_MERGE_MEDIA_WAIT_MS ?? 8000);
  const mergeTextWaitMs = Number(process.env.ROUTINE_MERGE_TEXT_WAIT_MS ?? 2000);
  const wait = group.every((g) => isMediaOnly(g.task.message_text)) ? mergeMediaWaitMs : mergeTextWaitMs;
  const now = Date.now();
  const baseWaitMs = group.length >= MERGE_MAX_MESSAGES ? 0 : Math.max(0, Math.min(newest.at + wait, oldest + MERGE_MAX_WAIT_MS) - now);
  const maxRemainMs = Math.max(0, oldest + MERGE_MAX_WAIT_MS - now);
  const downloading = group.length < MERGE_MAX_MESSAGES && maxRemainMs > 0 && hasDownloadingForBot(first.task.from_user_id, MERGE_MEDIA_DOWNLOAD_MAX_AGE_MS, botRoot);
  const waitMs = downloading ? Math.max(baseWaitMs, Math.min(MERGE_MEDIA_DOWNLOAD_POLL_MS, maxRemainMs)) : baseWaitMs;
  return { files: group.map((g) => g.fileName), waitMs, newest, extendedByMedia: downloading && baseWaitMs === 0 };
}

export function mergeTasks(tasks, nickname = '主人') {
  if (tasks.length === 1) return tasks[0];
  const last = tasks[tasks.length - 1];
  const parts = tasks.map((t) => String(t.message_text || ''));
  const lines = parts.map((p, i) => {
    const t = p.trim();
    return `${i + 1}. ${t.startsWith(IMAGE_ONLY_PREFIX) ? `[已接收用户发送的图片文件: ${t.slice(IMAGE_ONLY_PREFIX.length)}]` : t}`;
  });
  return {
    ...last,
    context_token: [...tasks].reverse().map((t) => t.context_token).find(Boolean) || last.context_token,
    message_text: `[${nickname}连着发了 ${tasks.length} 条消息，按顺序如下。请把它们当成一件事一起看，只回复一次]\n${lines.join('\n')}`,
    parts,
    merged_ids: tasks.map((t) => t.message_id),
  };
}

const typingShownFor = new Set();
const downloadWaitLoggedFor = new Set();
let pumpWakeTimer = null;

export function waitForBatch(batch, onWake = null) {
  const { fileName, task } = batch.newest;
  if (!typingShownFor.has(fileName)) {
    typingShownFor.add(fileName);
    if (typingShownFor.size > 100) typingShownFor.delete(typingShownFor.values().next().value);
    console.log(`[合并等待] 收到消息，先显示"正在输入"，${(batch.waitMs / 1000).toFixed(1)} 秒内没有新消息就开始处理`);
    try {
      if (task.from_user_id && task.context_token) {
        sendWechatTyping(task.from_user_id, task.context_token, 1, loadConfig(), { quiet: true }).catch(() => {});
      }
    } catch {}
  }
  if (batch.extendedByMedia && !downloadWaitLoggedFor.has(fileName)) {
    downloadWaitLoggedFor.add(fileName);
    if (downloadWaitLoggedFor.size > 100) downloadWaitLoggedFor.delete(downloadWaitLoggedFor.values().next().value);
    console.log('[合并等待] 检测到同用户有媒体正在下载，顺延合并窗口等待落盘');
  }
  if (pumpWakeTimer) clearTimeout(pumpWakeTimer);
  pumpWakeTimer = setTimeout(() => {
    pumpWakeTimer = null;
    if (onWake) onWake();
  }, batch.waitMs + 20);
  return pumpWakeTimer;
}
