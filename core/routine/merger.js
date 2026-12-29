import fs from 'node:fs';
import path from 'node:path';
import { sendWechatTyping, loadConfig, loadRuntimeState, saveRuntimeState } from '../wechat_reply.js';
import { claimInbox, finishInbox, failInbox, messageIdFromFileName, hasMediaDownloading } from '../inbox.js';
import { raiseAlert } from '../alert.js';
import { parseCredentialCommand } from '../skills.js';
import { findBotByName, parseMemoryCommand } from '../memory_history.js';
import { parseBrainCommand, isMenuPick } from './commands.js';
import { parseProposalCommand } from './proposals.js';

const MERGE_MAX_WAIT_MS = 20_000;
const MERGE_MAX_MESSAGES = 10;
const MERGE_MEDIA_DOWNLOAD_POLL_MS = 400;
const MERGE_MEDIA_DOWNLOAD_MAX_AGE_MS = 30_000;

export const RESET_COMMAND = /^\s*(\/reset|\/clear|\/new|新会话|重置会话|清除记忆)\s*$/i;
export const UPGRADE_COMMAND = /^\s*(\/upgrade|\/update|更新系统|系统更新|升级系统|检查更新|更新机器人|升级机器人|机器人更新)\s*$/i;
export const STATUS_QUESTION = /^(咋样了?|怎么样了?|好了吗|好了没有?|好了么|好没好|进度(呢|如何|怎么样)?|还没好吗?|还要多久|要多久|多久|完成了吗|完成了没|弄好了吗|弄好了没|搞定了吗|搞定了没|搞定没|还在弄吗|到哪了|到哪一步了|在吗|在不在|还在线吗|在线吗|人呢|还在吗|有在吗|你还在吗|人还在吗)[\s啊呀呢吧嘛哈～~。.!！?？…]*$/;
export const IMAGE_ONLY_PREFIX = '请查看并详细分析用户在微信发送的这张图片: ';

function isKnownBotHint(rawHint, botRoot = process.cwd()) {
  const want = String(rawHint || '').trim().toLowerCase();
  if (!want) return false;
  const self = path.basename(botRoot).toLowerCase();
  if (want === self) return true;
  try {
    const cfg = loadConfig(path.join(botRoot, 'config.json'));
    if (cfg?.bot_name && String(cfg.bot_name).trim().toLowerCase() === want) return true;
  } catch {}
  try {
    const mbPath = path.join(botRoot, 'data', 'state', 'manager_bots.json');
    if (fs.existsSync(mbPath)) {
      const list = JSON.parse(fs.readFileSync(mbPath, 'utf-8'));
      if (Array.isArray(list) && list.some((b) => String(b?.bot || '').toLowerCase() === want || String(b?.name || '').toLowerCase() === want)) {
        return true;
      }
    }
  } catch {}
  try {
    if (findBotByName(rawHint, { botsDir: path.dirname(botRoot) })) return true;
  } catch {}
  return false;
}

export function isInstantMessage(text, { hasBackground = false, coolingSeconds = 0, botRoot = process.cwd() } = {}) {
  const t = String(text || '').trim();
  if (RESET_COMMAND.test(t) || UPGRADE_COMMAND.test(t)) return true;
  if (STATUS_QUESTION.test(t) && (hasBackground || coolingSeconds > 0)) return true;
  const cmd = parseBrainCommand(t);
  if (cmd && cmd.kind !== 'once') return true;
  if (isMenuPick(t, botRoot)) return true;
  try {
    if (parseCredentialCommand(t)) return true;
    const memCmd = parseMemoryCommand(t);
    if (memCmd && (!memCmd.name || isKnownBotHint(memCmd.name, botRoot))) return true;
    const propCmd = parseProposalCommand(t);
    if (propCmd && (!propCmd.botHint || isKnownBotHint(propCmd.botHint, botRoot))) return true;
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
  const voiceFiles = tasks.flatMap((t) => (Array.isArray(t?.voice_files) ? t.voice_files : []));
  const merged = {
    ...last,
    context_token: [...tasks].reverse().map((t) => t.context_token).find(Boolean) || last.context_token,
    message_text: `[${nickname}连着发了 ${tasks.length} 条消息，按顺序如下。请把它们当成一件事一起看，只回复一次]\n${lines.join('\n')}`,
    parts,
    merged_ids: tasks.map((t) => t.message_id),
  };
  if (voiceFiles.length > 0) {
    merged.voice_files = voiceFiles;
  } else {
    delete merged.voice_files;
  }
  return merged;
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

export function isMessageHandled(messageId) {
  return (loadRuntimeState('routine').recent_handled_ids || []).includes(messageId);
}

export function rememberMessageHandled(messageId) {
  const handled = loadRuntimeState('routine').recent_handled_ids || [];
  if (!handled.includes(messageId)) {
    saveRuntimeState('routine', { recent_handled_ids: [...handled, messageId].slice(-500) });
  }
}

export function claimBatchFiles(files, skipped = new Set()) {
  const claimed = [];
  for (const fileName of files) {
    const messageId = messageIdFromFileName(fileName);
    let claimedPath = null;
    try {
      claimedPath = claimInbox(fileName);
      const task = JSON.parse(fs.readFileSync(claimedPath, 'utf-8'));
      if (isMessageHandled(messageId)) {
        console.log(`[去重] 消息 ${messageId} 已经处理过，跳过。`);
        finishInbox(claimedPath);
        continue;
      }
      claimed.push({ messageId, claimedPath, task });
    } catch (err) {
      console.error(`[收件箱] 无法读取 ${fileName}，移到 failed/:`, err.message);
      skipped.add(fileName);
      try { failInbox(fileName, claimedPath ? 'processing' : 'pending'); } catch {}
      raiseAlert('message_failed', `收件箱里有一条消息文件读不出来（${fileName}），已移到 failed/`);
    }
  }
  return claimed;
}
