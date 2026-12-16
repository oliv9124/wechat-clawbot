const keepNoProxy = (v) => [...new Set(['127.0.0.1', 'localhost', ...String(v || '').split(',').map((x) => x.trim()).filter(Boolean)])].join(',');
process.env.NO_PROXY = keepNoProxy(process.env.NO_PROXY);
process.env.no_proxy = keepNoProxy(process.env.no_proxy);

import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  sendWechatReply,
  sendWechatTyping,
  loadConfig,
  loadRuntimeState,
  saveRuntimeState,
  describeText,
  describePath,
  writeJsonAtomic,
} from './wechat_reply.js';
import {
  enqueueInbox,
  listPending,
  claimInbox,
  finishInbox,
  retryOrFailInbox,
  failInbox,
  requeueProcessing,
  messageIdFromFileName,
} from './inbox.js';
import { RESET_MARKER, MEMORY_MAX_CHARS, TOPIC_MAX_CHARS } from './memory_config.js';
import { memoryMode, useStandaloneHistory, parseMemoryCommand, findBotByName, showChanges, undoItems } from './memory_history.js';
import { parseCredentialCommand, saveSkillCredential, credentialHelp, isInstalled } from './skills.js';
import { raiseAlert } from './alert.js';
import { cleanupOldSessions, referencedIds, describeCleanup } from './session_cleanup.js';
import { AGY_STREAM_ARGS, agyInputLine, agyOutcome, agyContextTokens, recordAgentResult } from './agent_health.js';
import {
  menuPick,
  listAgyModels,
  accountDefaultModel,
  chosenModel,
  brainMenuItems,
  brainMenuText,
  modelMenuItems,
  modelMenuText,
  isModelSelectionError,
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
  isCodexModelError,
} from './brain_menu.js';
import { readAgyUsage, readCodexLimits, parseAgyQuotaError, quotaReportText } from './quota.js';
import {
  RESET_COMMAND,
  UPGRADE_COMMAND,
  STATUS_QUESTION,
  isQuickStatusMessage,
  pickBatch,
  mergeTasks,
  waitForBatch,
} from './routine/merger.js';
import {
  PushRateLimiter,
  CONVERSATION_LOST_NOTICE,
  agentLoginNotice,
  timeoutNotice,
  extractMediaPaths,
  agyTurnImages,
  attachTurnMedia,
  newReplyTagsFile,
  peekReplyTags,
  takeReplyTags,
  withReplyTags,
  cleanOldReplyTags,
  lastRotationBoundary,
  conversationRotationReason,
  formatFriendlyError,
  createDeliverer,
} from './routine/delivery.js';
import {
  FULL_REPLIES_ON_NEW_SESSION,
  createChatLogger,
  getRecentChatContext,
  loadBotMemory,
} from './routine/memory_loader.js';

const botRoot = process.cwd();
const MEMORY_MODE = memoryMode(botRoot);
if (MEMORY_MODE === 'standalone') useStandaloneHistory(botRoot);
const MEMORY_REVIEW = MEMORY_MODE === 'standalone';
const MANAGED = MEMORY_MODE === 'managed';
const REQUEST_WAIT_MS = Number(process.env.CLAWBOT_REQUEST_WAIT_MS) || 20_000;

function resolvePort() {
  if (process.env.PORT) return parseInt(process.env.PORT, 10);
  const cfg = loadConfig();
  if (cfg.port) return parseInt(cfg.port, 10);
  if (cfg.webhook_url) {
    const m = cfg.webhook_url.match(/:(\d+)/);
    if (m) return parseInt(m[1], 10);
  }
  return 18888;
}

const PORT = resolvePort();
const HOST = '127.0.0.1';
const dataDir = path.join(botRoot, 'data');
const appendLog = createChatLogger(botRoot);
const pushRateLimiter = new PushRateLimiter();
const deliverResultToWechat = createDeliverer({ botRoot, pushRateLimiter, appendLog });
cleanOldReplyTags(botRoot);

let activeAgents = 0;
const AGENT_TIMEOUT_MS = Number(process.env.ROUTINE_AGENT_TIMEOUT_MS) || 60 * 60_000;

const CODEX_EXE = process.env.CLAWBOT_CODEX_EXE || 'codex';
const CODEX_HOME_DIR = process.env.CLAWBOT_CODEX_HOME || path.join(process.env.HOME || botRoot, '.codex');
const CODEX_ROTATE_TOKENS = Number(process.env.ROUTINE_CODEX_ROTATE_TOKENS) || 60000;
const CODEX_IDLE_ROTATE_MS = (Number(process.env.ROUTINE_CODEX_IDLE_ROTATE_MINUTES) || 120) * 60_000;

function parseBrainCommand(text) {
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

const CODEX_WORK_NOTE = `
[干活提示]
1. 画图、改照片都用你自带的生图工具（改照片时把主人发来的照片当参考图）。画好后系统会自动发给主人，回复里不用写路径。
2. clawbot-cap 这类命令要跑几十秒到几分钟：等它跑完、看到输出再决定下一步，没跑完就接着等，不要当成失败另想办法。
3. 做好的文件（Word、PDF、表格、视频等）放在你的文件夹里，回复里单独一行写 file:// 加完整路径，系统才会发给主人，比如 file://${botRoot}/data/docs/周报.docx
4. 写文章、写代码、做文档、写网页都自己直接做。做 PDF 照 documents 技能，发布网站照 website 技能。
5. 主人让你做新东西，就这次新做一份；文件夹里已有的文件（可能是默认大脑刚做的）不能当成你这次做好的。只有主人要"再发一次"以前的东西，才发旧文件。
`;

function codexSkillsIndex() {
  const dir = path.join(botRoot, '.agents', 'skills');
  const lines = [];
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === 'codex-work') continue;
      const md = path.join(dir, name, 'SKILL.md');
      let text = '';
      try { text = fs.readFileSync(md, 'utf8'); } catch { continue; }
      const desc = ((text.match(/^description:\s*(.+)$/m) || [])[1] || '').trim().slice(0, 120);
      lines.push(`- ${name}：${desc}（说明书 ${path.relative(botRoot, md)}）`);
    }
  } catch {}
  return (lines.length ? `\n[可用技能：要用哪个，先读它的说明书，再照着做]\n${lines.join('\n')}\n` : '') + CODEX_WORK_NOTE;
}

function codexTokenInfo(threadId) {
  const out = { context: 0, rateLimits: null };
  if (!threadId) return out;
  const ls = (p) => { try { return fs.readdirSync(p).sort(); } catch { return []; } };
  const base = path.join(CODEX_HOME_DIR, 'sessions');
  const dirs = [];
  for (const y of ls(base).slice(-2)) {
    for (const m of ls(path.join(base, y)).slice(-2)) {
      for (const d of ls(path.join(base, y, m)).slice(-3)) dirs.push(path.join(base, y, m, d));
    }
  }
  for (const dir of dirs.reverse()) {
    const name = ls(dir).find((n) => n.endsWith(`-${threadId}.jsonl`));
    if (!name) continue;
    try {
      const file = path.join(dir, name);
      const size = fs.statSync(file).size;
      const len = Math.min(size, 1024 * 1024);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0 && !(out.context && out.rateLimits); i--) {
        if (!lines[i].includes('"token_count"')) continue;
        try {
          const p = JSON.parse(lines[i]).payload || {};
          const u = p.info?.last_token_usage;
          if (!out.context && u && Number.isFinite(u.input_tokens)) out.context = u.input_tokens + (Number(u.output_tokens) || 0);
          if (!out.rateLimits && p.rate_limits && (p.rate_limits.primary || p.rate_limits.secondary)) out.rateLimits = p.rate_limits;
        } catch {}
      }
    } catch {}
    if (!out.context) console.warn(`[Codex] 会话 ${threadId} 的记录里没有用量，这次不按大小换会话`);
    return out;
  }
  console.warn(`[Codex] 没找到会话 ${threadId} 的用量记录，这次不按大小换会话`);
  return out;
}

const CODEX_IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
function codexTurnImage(threadId, sinceMs) {
  const found = [];
  const scan = (dir) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (!CODEX_IMAGE_RE.test(n)) continue;
      const p = path.join(dir, n);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs >= sinceMs) found.push({ p, t: st.mtimeMs });
      } catch {}
    }
  };
  if (threadId) scan(path.join(CODEX_HOME_DIR, 'generated_images', threadId));
  scan(path.join(botRoot, 'data', 'cap', 'images'));
  if (!found.length) return null;
  const latest = found.sort((a, b) => a.t - b.t).pop().p;
  const dir = path.join(botRoot, 'data', 'gpt-images');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dest = path.join(dir, `${stamp}-${crypto.randomBytes(2).toString('hex')}${path.extname(latest).toLowerCase()}`);
  fs.copyFileSync(latest, dest);
  return dest;
}

const QUOTA_WEEK_WARN = String(process.env.ROUTINE_QUOTA_WEEK_WARN || '70,90').split(',').map(Number).filter((n) => n > 0).sort((a, b) => a - b);
const QUOTA_5H_WARN = Number(process.env.ROUTINE_QUOTA_5H_WARN) || 90;
const QUOTA_ADMIN_WARN = Number(process.env.ROUTINE_QUOTA_ADMIN_WARN) || 80;
const CODEX_QUOTA_ERROR = /usage.?limit|hit your (usage )?limit|rate.?limit|too many requests|\b429\b|quota/i;
const quotaPct = (w) => Math.round(Number(w?.used_percent) || 0);

function bjWhen(sec) {
  const ms = Number(sec) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms + 8 * 3600_000);
  const t = new Date(Date.now() + 8 * 3600_000);
  const hm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  const days = Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())) / 86400_000);
  return days === 0 ? `今天 ${hm}` : days === 1 ? `明天 ${hm}` : `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${hm}`;
}

function noteCodexQuota(limits) {
  if (!limits || (!limits.primary && !limits.secondary)) return '';
  const prev = loadRuntimeState('codex_quota');
  const week = limits.secondary || null;
  const h5 = limits.primary || null;
  const sameWeek = week && Math.abs(Number(week.resets_at) - Number(prev.week_resets_at || 0)) < 6 * 3600;
  const same5h = h5 && Math.abs(Number(h5.resets_at) - Number(prev.h5_resets_at || 0)) < 600;
  let weekWarned = sameWeek ? Number(prev.week_warned) || 0 : 0;
  let adminWarned = sameWeek ? Boolean(prev.week_admin_warned) : false;
  let h5Warned = same5h ? Boolean(prev.h5_warned) : false;
  const notes = [];
  const wp = quotaPct(week);
  const level = week ? [...QUOTA_WEEK_WARN].reverse().find((l) => wp >= l) || 0 : 0;
  if (level > weekWarned) {
    notes.push(level >= QUOTA_WEEK_WARN[QUOTA_WEEK_WARN.length - 1]
      ? `GPT 本周额度已经用了 ${wp}%，快用完了，${bjWhen(week.resets_at)} 重置；用完会自动换回默认大脑`
      : `GPT 本周额度已经用了 ${wp}%，${bjWhen(week.resets_at)} 重置，省着点用`);
    weekWarned = level;
  }
  const hp = quotaPct(h5);
  if (h5 && hp >= QUOTA_5H_WARN && !h5Warned) {
    if (!notes.length) notes.push(`GPT 这 5 小时的额度已经用了 ${hp}%，${bjWhen(h5.resets_at)} 恢复`);
    h5Warned = true;
  }
  if (week && wp >= QUOTA_ADMIN_WARN && !adminWarned) {
    raiseAlert('gpt_quota', `GPT 本周额度已用 ${wp}%，${bjWhen(week.resets_at)} 重置`);
    adminWarned = true;
  }
  saveRuntimeState('codex_quota', {
    primary: h5,
    secondary: week,
    plan_type: limits.plan_type || null,
    reached: limits.rate_limit_reached_type || null,
    at: Date.now(),
    week_resets_at: week ? Number(week.resets_at) : prev.week_resets_at ?? null,
    week_warned: weekWarned,
    week_admin_warned: adminWarned,
    h5_resets_at: h5 ? Number(h5.resets_at) : prev.h5_resets_at ?? null,
    h5_warned: h5Warned,
  });
  return notes.length ? `（提醒：${notes.join('；')}。）` : '';
}

function codexQuotaExhausted() {
  const q = loadRuntimeState('codex_quota');
  const nowSec = Date.now() / 1000;
  return [q.secondary, q.primary].find((w) => w && quotaPct(w) >= 100 && Number(w.resets_at) > nowSec) || null;
}

function codexQuotaReport(mode) {
  const q = loadRuntimeState('codex_quota');
  const brainNow = mode === 'codex' ? '现在用的是 GPT。' : '现在用的是默认大脑。';
  if (!q.at || (!q.primary && !q.secondary)) return `还没记下 GPT 的额度（用过一次 GPT 以后再问就有了）。${brainNow}`;
  const mins = Math.round((Date.now() - q.at) / 60000);
  const ago = mins < 1 ? '刚才' : mins < 60 ? `${mins} 分钟前` : mins < 48 * 60 ? `${Math.round(mins / 60)} 小时前` : `${Math.round(mins / 1440)} 天前`;
  const nowSec = Date.now() / 1000;
  const line = (w, name, verb) => (Number(w.resets_at) <= nowSec
    ? `${name}的额度 ${bjWhen(w.resets_at)} 已经${verb}过了（之前用了 ${quotaPct(w)}%）`
    : `${name}已用 ${quotaPct(w)}%，${bjWhen(w.resets_at)} ${verb}`);
  const lines = [`GPT 额度（${ago}用 GPT 时看到的）：`];
  if (q.secondary) lines.push(line(q.secondary, '本周', '重置'));
  if (q.primary) lines.push(line(q.primary, '这 5 小时', '恢复'));
  lines.push(brainNow);
  return lines.join('\n');
}

let codexBusy = 0;
function runCodex(promptText, threadId = null, freshPrompt = null, tagsFile = null) {
  const tagsPath = tagsFile || newReplyTagsFile(botRoot);
  try { fs.appendFileSync(tagsPath, 'GPT\n'); } catch {}
  const startedAt = Date.now();
  let model = null;
  let effort = null;
  try {
    const st = loadRuntimeState('brain');
    model = chosenCodexModel(st);
    effort = chosenEffort(st);
  } catch {}
  return new Promise((resolve, reject) => {
    const args = [
      'exec',
      ...(threadId ? ['resume'] : []),
      '--json',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
      ...(model ? ['-m', model.id] : []),
      ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ...(threadId ? [threadId] : []),
      '-',
    ];
    console.log(`[调用 Codex]: 会话ID=${threadId || '(全新会话)'}${model ? `，模型=${model.id}` : ''}${effort ? `，推理=${effort}` : ''}`);
    activeAgents++;
    const child = execFile(CODEX_EXE, args, {
      cwd: botRoot,
      timeout: AGENT_TIMEOUT_MS,
      env: { ...process.env, CODEX_HOME: CODEX_HOME_DIR, CLAWBOT_REPLY_TAGS: tagsPath },
      maxBuffer: 50 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      activeAgents--;
      const tags = takeReplyTags(tagsPath);
      let thread = threadId;
      const texts = [];
      let usage = null;
      let failure = '';
      for (const line of String(stdout || '').split('\n')) {
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'thread.started' && ev.thread_id) thread = ev.thread_id;
        else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) texts.push(ev.item.text);
        else if (ev.type === 'turn.completed') usage = ev.usage || null;
        else if (ev.type === 'turn.failed' || ev.type === 'error') failure = String(ev.error?.message || ev.message || 'Codex 出错');
      }
      const reply = String(texts[texts.length - 1] || '').trim();
      if (error || failure || !reply) {
        const tail = String(stderr || '').trim().slice(-300);
        if (model && isCodexModelError(`${failure} ${tail}`)) {
          console.error(`[Codex] 选的模型 ${model.id} 用不了（Codex 不认这个模型）`);
          const err = new Error(`Codex processing failed: 模型 ${model.id} 用不了`);
          err.agentFailure = 'model';
          err.chosenModel = model;
          err.tags = tags;
          return reject(err);
        }
        const kind = error?.killed ? 'timeout'
          : /log ?in|401|unauthori[sz]ed|refresh.?token/i.test(`${tail} ${failure}`) ? 'auth'
            : CODEX_QUOTA_ERROR.test(`${tail} ${failure}`) ? 'quota' : 'error';
        if (kind === 'quota') { try { noteCodexQuota(codexTokenInfo(thread).rateLimits); } catch {} }
        if (threadId && kind === 'error') {
          console.warn(`[Codex] 会话 ${threadId} 接不上，开新会话重试`);
          return runCodex(freshPrompt || promptText, null, null, tagsPath)
            .then((res) => resolve({ ...res, resumeFailed: true, tags: [...new Set([...tags, ...(res.tags || [])])] }))
            .catch(reject);
        }
        console.error(`[Codex exec error]: ${kind} ${failure || tail || `exit ${error?.code ?? '-'}`}`);
        const err = new Error(`Codex processing failed: ${failure || tail || 'no reply'}`);
        err.agentFailure = kind;
        err.tags = tags;
        if (model) err.chosenModel = model;
        return reject(err);
      }
      let finalReply = reply;
      try {
        if (!extractMediaPaths(reply, botRoot).images.length) {
          const img = codexTurnImage(thread, startedAt);
          if (img) {
            finalReply = `${reply}\nfile://${img}`;
            console.log(`[GPT 画的图] 回复里没带，自动补发：${describePath(img)}`);
          }
        }
      } catch (e) {
        console.warn(`[GPT 画的图] 没能补发：${e.message}`);
      }
      try { finalReply = attachTurnMedia(finalReply, startedAt, [], botRoot); } catch (e) { console.warn(`[补发] 没能补发：${e.message}`); }
      const info = codexTokenInfo(thread);
      const context = info.context;
      if (usage) console.log(`[Codex 用量]: 会话累计输入 ${usage.input_tokens ?? '?'}（其中缓存 ${usage.cached_input_tokens ?? '?'}），输出 ${usage.output_tokens ?? '?'}；会话现在约 ${context} tokens`);
      let notice = '';
      try { notice = noteCodexQuota(info.rateLimits); } catch (e) { console.warn(`[GPT 额度] 没记下：${e.message}`); }
      if (info.rateLimits) console.log(`[GPT 额度] 本周已用 ${quotaPct(info.rateLimits.secondary)}%，这 5 小时已用 ${quotaPct(info.rateLimits.primary)}%${notice ? '（这次提醒主人）' : ''}`);
      resolve({ reply: finalReply, conversationId: thread, contextTokens: context, tags, brain: 'codex', notice });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(promptText);
  });
}

function runAgent(promptText, conversationId = null, freshPrompt = null, tagsFile = null) {
  const tagsPath = tagsFile || newReplyTagsFile(botRoot);
  const startedAt = Date.now();
  let model = null;
  try { model = chosenModel(loadRuntimeState('brain')); } catch {}
  return new Promise((resolve, reject) => {
    const args = ['--dangerously-skip-permissions'];
    if (model) args.push('--model', model.id);
    if (conversationId) {
      args.push('--conversation', conversationId);
    }
    args.push(...AGY_STREAM_ARGS);

    console.log(`[调用 agy]: 会话ID=${conversationId || '(全新会话)'}${model ? `，模型=${model.id}` : ''}`);

    activeAgents++;
    const child = execFile(
      'agy',
      args,
      {
        cwd: botRoot,
        timeout: AGENT_TIMEOUT_MS,
        env: { ...process.env, CLAWBOT_REPLY_TAGS: tagsPath },
        maxBuffer: 20 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        activeAgents--;
        const tags = takeReplyTags(tagsPath);
        const outcome = agyOutcome(error, stdout, stderr);
        if (!outcome.ok) {
          if (model && isModelSelectionError(`${stderr}\n${outcome.reason || ''}`)) {
            console.error(`[agy] 选的模型 ${model.id} 用不了（agy 不认这个模型）`);
            const err = new Error(`Agent processing failed: 模型 ${model.id} 用不了`);
            err.agentFailure = 'model';
            err.chosenModel = model;
            err.tags = tags;
            return reject(err);
          }
          const quotaHit = parseAgyQuotaError(`${stderr}\n${stdout}`);
          if (quotaHit) {
            recordAgentResult('routine', outcome);
            try { saveRuntimeState('agy_quota', { hit_at: Date.now(), resets_at: quotaHit.resetsAt }); } catch {}
            console.error(`[agy] 额度用完了${quotaHit.resetsAt ? `，大约 ${bjWhen(quotaHit.resetsAt / 1000)} 恢复` : ''}`);
            const err = new Error('Agent processing failed: Antigravity 额度用完了');
            err.agentFailure = 'agy_quota';
            err.agyQuota = quotaHit;
            err.tags = tags;
            if (model) err.chosenModel = model;
            return reject(err);
          }
          if (conversationId && outcome.kind === 'error') {
            console.warn(`[agy] 会话 ${conversationId} 恢复失败，自动创建全新会话重试...`);
            return runAgent(freshPrompt || promptText, null, null, tagsPath)
              .then((res) => resolve({ ...res, resumeFailed: true, tags: [...new Set([...tags, ...(res.tags || [])])] }))
              .catch(reject);
          }
          recordAgentResult('routine', outcome);
          const detail = outcome.kind === 'auth'
            ? outcome.reason
            : String(stderr || '').trim().slice(-300) || `exit ${error?.code ?? error?.signal ?? 'status ERROR'}`;
          console.error(`[agy exec error]: code=${error?.code ?? '-'} signal=${error?.signal ?? '-'} ${detail}`);
          const err = new Error(`Agent processing failed: ${detail}`);
          err.agentFailure = outcome.kind;
          err.tags = tags;
          if (model) err.chosenModel = model;
          return reject(err);
        }

        recordAgentResult('routine', outcome);
        if (outcome.warning) console.warn(`[agy 提示] 有回复，但带着提示（照常使用回复）：${outcome.warning}`);
        const usage = outcome.json.usage;
        if (usage) console.log(`[agy 用量]: 输入 ${usage.input_tokens ?? '?'} tokens，输出 ${usage.output_tokens ?? '?'} tokens`);
        const agyConv = outcome.json.conversation_id || conversationId;
        let agyReply = outcome.json.response || '';
        try { agyReply = attachTurnMedia(agyReply, startedAt, agyTurnImages(agyConv, startedAt, botRoot), botRoot); } catch (e) { console.warn(`[补发] 没能补发：${e.message}`); }
        resolve({ reply: agyReply, conversationId: agyConv, contextTokens: agyContextTokens(stdout), tags });
      }
    );
    child.stdin.on('error', () => {});
    child.stdin.end(agyInputLine(promptText));
  });
}

const activeBackgroundTasks = new Set();
const backgroundTasks = new Map();
const MAX_ACTIVE_AGENTS = 2;
const SOFT_TIMEOUT_MS = Number(process.env.ROUTINE_SOFT_TIMEOUT_MS) || 90000;
const PROGRESS_PING_MS = Number(process.env.ROUTINE_PROGRESS_PING_MS) || 15 * 60_000;
const PROGRESS_PING_MAX = process.env.ROUTINE_PROGRESS_PING_MAX !== undefined ? Number(process.env.ROUTINE_PROGRESS_PING_MAX) : 3;
const TYPING_REFRESH_MS = Number(process.env.ROUTINE_TYPING_REFRESH_MS) || 20000;

let mainConversationBusy = false;
let mainConversationGeneration = 0;
let mainBusyEpoch = 0;
let sideConversation = { epoch: -1, generation: -1, id: null, running: false };
const resetSideConversation = (epoch = -1) => {
  sideConversation = { epoch, generation: mainConversationGeneration, id: null, running: false };
};

function resolveBotName(name, botsDir, config) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;
  const self = path.basename(botRoot);
  if (want === self.toLowerCase() || want === String(config.bot_name || '').toLowerCase()) return self;
  if (!MANAGED) return findBotByName(name, { botsDir });
  let list = [];
  try { list = loadRuntimeState('manager_bots'); } catch {}
  const hit = (Array.isArray(list) ? list : []).find((b) => String(b.bot).toLowerCase() === want || String(b.name).toLowerCase() === want);
  return hit ? hit.bot : null;
}

function cleanOldRequests() {
  const dir = path.join(dataDir, 'requests');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return; }
  for (const f of files) {
    try {
      if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 600_000) fs.rmSync(path.join(dir, f), { force: true });
    } catch {}
  }
}

function codexQuotaNote() {
  const empty = codexQuotaExhausted();
  if (empty) return `额度用完了，${bjWhen(empty.resets_at)} 恢复`;
  const w = loadRuntimeState('codex_quota').secondary;
  return w && Number(w.resets_at) * 1000 > Date.now() ? `本周额度用了 ${quotaPct(w)}%` : '';
}

function withModelHint(text, err) {
  return err?.chosenModel && err.agentFailure !== 'auth' ? `${text}\n${modelErrorHint(err.chosenModel.name)}` : text;
}

const codexCatalog = () => listCodexModels({ exe: CODEX_EXE, cwd: botRoot, env: { ...process.env, CODEX_HOME: CODEX_HOME_DIR } });

async function quotaCommandReply(st, config) {
  const codexEnabled = Boolean(config.codex_brain);
  const [agy, codex] = await Promise.all([
    readAgyUsage({ cwd: botRoot, env: process.env }),
    codexEnabled ? readCodexLimits({ exe: CODEX_EXE, cwd: botRoot, env: { ...process.env, CODEX_HOME: CODEX_HOME_DIR } }) : null,
  ]);
  console.log(`[额度] 直接查，不调用 AI：Antigravity ${agy.ok ? `查到 ${agy.rows.length} 项` : `没查到（${agy.why}）`}${codexEnabled ? `，GPT ${codex.ok ? '查到了' : `没查到（${codex.why}）`}` : ''}`);
  let agyHit = null;
  try { agyHit = loadRuntimeState('agy_quota'); } catch {}
  const codexRecorded = codexEnabled && !codex.ok ? codexQuotaReport(st.mode).split('\n').slice(0, -1).join('\n') : '';
  return quotaReportText({ agy, codex, codexEnabled, codexRecorded, agyHit, mode: codexEnabled && st.mode === 'codex' ? 'codex' : 'agy', when: bjWhen });
}

function agyQuotaNotice(q, config) {
  const when = q?.resetsAt ? bjWhen(q.resetsAt / 1000) : '';
  return `默认大脑（Antigravity）的额度用完了${when ? `，大约${when} 恢复` : '，要过一阵才能恢复'}。${config?.codex_brain ? '急的话说「切到 GPT」先用 GPT；' : ''}发「额度」可以看还剩多少。`;
}

async function brainCommandReply(cmd, pick, config) {
  const now = Date.now();
  const st = loadRuntimeState('brain');
  const chosen = chosenModel(st);
  const gptChosen = chosenCodexModel(st);
  const gptEffort = chosenEffort(st);
  const defaultName = accountDefaultModel();
  const codexCfg = codexConfig(CODEX_HOME_DIR);
  if (pick && !pick.item) {
    console.log(`[菜单] 回了 ${pick.n}，菜单里没有这一项`);
    return `菜单里没有 ${pick.n}，回 1–${pick.menu.items.length} 里的数字（不换了就说别的）。`;
  }
  if (pick) saveRuntimeState('brain', { menu: null });
  const noCodex = '这个号没开 GPT 大脑，要用的话请管理员开一下。';
  const codexBlocked = () => {
    if (!config.codex_brain) return noCodex;
    const empty = codexQuotaExhausted();
    if (!empty) return '';
    console.log('[切换大脑] GPT 额度用完了，没切');
    return `GPT 的额度用完了，${bjWhen(empty.resets_at)} 恢复，先接着用默认的大脑。`;
  };
  const toCodex = () => {
    const blocked = codexBlocked();
    if (blocked) return blocked;
    saveRuntimeState('brain', { mode: 'codex', changed_at: now, last_used_at: now });
    console.log('[切换大脑] GPT（Codex）');
    return '好，接下来用 GPT 回答（说「切回来」换回）。';
  };
  const toAgy = () => {
    saveRuntimeState('brain', { mode: 'agy', changed_at: now });
    console.log('[切换大脑] Antigravity');
    return `好，换回来了，接下来用默认的大脑回答${chosen ? `（模型：${chosen.name}）` : ''}。`;
  };
  const usingCodex = st.mode === 'codex' && Boolean(config.codex_brain);
  const leftCodex = usingCodex ? '也从 GPT 切回了 Antigravity。' : '';
  const joinedCodex = usingCodex ? '' : '也切到了 GPT。';
  if (pick?.menu.kind === 'brain') return pick.item.brain === 'codex' ? toCodex() : toAgy();
  if (pick?.menu.kind === 'effort' || pick?.menu.kind === 'gpt_model') {
    const blocked = codexBlocked();
    if (blocked) return blocked;
    if (pick.menu.kind === 'effort') {
      const e = pick.item.effort;
      saveRuntimeState('brain', { mode: 'codex', changed_at: now, last_used_at: now, gpt_effort: e === pick.menu.default_effort ? null : e });
      console.log(`[切换推理强度] ${e}`);
      return `GPT 的推理强度改成「${effortName(e)}」，下一条消息生效。${joinedCodex}`;
    }
    const item = pick.item;
    const levels = Array.isArray(item.levels) ? item.levels : [];
    const dropEffort = Boolean(gptEffort && levels.length && !levels.includes(gptEffort));
    saveRuntimeState('brain', {
      mode: 'codex',
      changed_at: now,
      last_used_at: now,
      gpt_model: item.reset ? null : item.id,
      gpt_model_name: item.reset ? null : item.name,
      ...(dropEffort ? { gpt_effort: null } : {}),
    });
    console.log(`[切换 GPT 模型] ${item.reset ? '恢复默认' : item.id}`);
    const what = item.reset ? `已恢复 GPT 的默认模型${pick.menu.default_name ? `（${pick.menu.default_name}）` : ''}` : `已切换到 ${pick.n}. ${item.name}`;
    const fallback = codexCfg.effort || item.defaultLevel;
    const effortNote = dropEffort ? `这个模型没有「${effortName(gptEffort)}」这一档，推理强度回到默认${fallback ? `的「${effortName(fallback)}」` : ''}。` : '';
    return `${what}，下一条消息生效。${joinedCodex}${effortNote}`;
  }
  if (pick) {
    if (pick.item.reset) {
      saveRuntimeState('brain', { mode: 'agy', changed_at: now, agy_model: null, agy_model_name: null });
      console.log('[切换模型] Antigravity 恢复默认');
      return `已恢复默认模型${defaultName ? `（${defaultName}）` : ''}，下一条消息生效。${leftCodex}`;
    }
    saveRuntimeState('brain', { mode: 'agy', changed_at: now, agy_model: pick.item.id, agy_model_name: pick.item.name });
    console.log(`[切换模型] ${pick.item.id}`);
    return `已切换到 ${pick.n}. ${pick.item.name}，下一条消息生效。${leftCodex}`;
  }
  if (cmd.kind === 'on') return toCodex();
  if (cmd.kind === 'off') return toAgy();
  if (cmd.kind === 'reset') {
    saveRuntimeState('brain', { mode: 'agy', changed_at: now, agy_model: null, agy_model_name: null, gpt_model: null, gpt_model_name: null, gpt_effort: null });
    console.log('[切换大脑] 大脑和模型都恢复默认');
    const gptToo = gptChosen || gptEffort ? 'GPT 的模型和推理强度也恢复默认了。' : '';
    return `好，大脑和模型都恢复默认了：接下来用 Antigravity、账号设置里的模型${defaultName ? `（${defaultName}）` : ''}回答。${gptToo}`;
  }
  if (cmd.kind === 'quota') return quotaCommandReply(st, config);
  if (cmd.kind === 'brain_menu') {
    saveRuntimeState('brain', { menu: { kind: 'brain', at: now, items: brainMenuItems() } });
    const modelName = chosen ? chosen.name : defaultName ? `${defaultName}，账号默认` : '账号默认';
    let codexNote = '';
    if (config.codex_brain) {
      const cat = gptChosen ? null : await codexCatalog();
      const def = cat?.ok ? codexDefaultModel(cat.models, codexCfg) : null;
      const eff = gptEffort || codexDefaultEffort(def, codexCfg);
      codexNote = [
        `模型：${gptChosen ? gptChosen.name : def ? `${def.name}，默认` : '默认'}`,
        eff ? `推理：${effortName(eff)}${gptEffort ? '' : '，默认'}` : '',
        codexQuotaNote(),
      ].filter(Boolean).join('；');
    }
    console.log('[大脑菜单] 已发');
    return brainMenuText({ mode: st.mode, codexEnabled: Boolean(config.codex_brain), codexNote, modelName });
  }
  if (cmd.kind === 'gpt_model_menu' || cmd.kind === 'effort_menu' || (cmd.kind === 'model_menu' && usingCodex)) {
    if (!config.codex_brain) return noCodex;
    const cat = await codexCatalog();
    if (!cat.ok) {
      saveRuntimeState('brain', { menu: null });
      console.warn(`[GPT 菜单] 没拿到模型目录：Codex ${cat.why}${cat.detail ? `（${cat.detail}）` : ''}`);
      return `暂时拿不到 GPT 的模型目录（Codex ${cat.why}），过一会儿再试。`;
    }
    const def = codexDefaultModel(cat.models, codexCfg);
    if (cmd.kind === 'effort_menu') {
      const cur = (gptChosen && cat.models.find((m) => m.id === gptChosen.id)) || def;
      const levels = cur?.levels?.length ? cur.levels : ['low', 'medium', 'high', 'xhigh', 'max'];
      const defaultEffort = codexDefaultEffort(cur, codexCfg);
      saveRuntimeState('brain', { menu: { kind: 'effort', at: now, items: effortMenuItems(levels), default_effort: defaultEffort } });
      console.log(`[推理菜单] 已发：${levels.length} 档`);
      return effortMenuText({ levels, chosen: gptEffort, defaultEffort, modelName: cur?.name || gptChosen?.name || '' });
    }
    saveRuntimeState('brain', { menu: { kind: 'gpt_model', at: now, items: codexModelMenuItems(cat.models, def), default_name: def?.name || '' } });
    console.log(`[GPT 模型菜单] 已发：${cat.models.length} 个`);
    return codexModelMenuText({ models: cat.models, chosen: gptChosen, def });
  }
  const res = await listAgyModels({ cwd: botRoot, env: process.env });
  if (!res.ok) {
    saveRuntimeState('brain', { menu: null });
    console.warn(`[模型菜单] 没拿到模型列表：agy ${res.why}${res.detail ? `（${res.detail}）` : ''}`);
    return `暂时拿不到模型列表（agy ${res.why}），过一会儿再试。现在用的是${chosen ? `「${chosen.name}」` : `账号默认的模型${defaultName ? `「${defaultName}」` : ''}`}。`;
  }
  saveRuntimeState('brain', { menu: { kind: 'model', at: now, items: modelMenuItems(res.models) } });
  console.log(`[模型菜单] 已发：${res.models.length} 个${res.hidden ? `（另有 ${res.hidden} 个 Claude 不列）` : ''}`);
  return modelMenuText({ models: res.models, chosen, defaultName });
}

async function handleWechatTask(task) {
  const { from_user_id, message_text, context_token } = task;
  const config = loadConfig();

  if (!config.authorized_user_id || from_user_id !== config.authorized_user_id) {
    console.warn(`[拒绝处理] 消息不是来自本实例绑定的授权用户 (${from_user_id || '未知'})，已忽略。`);
    return null;
  }

  console.log('\n================== [微信消息开始处理] ==================');
  console.log(`用户ID: ${from_user_id}`);
  console.log(`消息内容: ${describeText(message_text)}`);

  const brainCmd = parseBrainCommand(message_text);
  let menuChoice = null;
  try {
    const brainState = loadRuntimeState('brain');
    menuChoice = brainCmd ? null : menuPick(message_text, brainState);
    if (brainState.menu && !menuChoice && !/_menu$/.test(brainCmd?.kind || '')) saveRuntimeState('brain', { menu: null });
  } catch (e) {
    console.warn(`[菜单] 运行状态读写失败：${e.message}`);
  }

  const credential = parseCredentialCommand(message_text);
  if (credential) {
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
    console.log('====================================================\n');
    return null;
  }

  appendLog(`微信接收 (${from_user_id}): ${message_text}`);

  if (RESET_COMMAND.test(message_text)) {
    mainConversationGeneration++;
    resetSideConversation(mainConversationBusy ? mainBusyEpoch : -1);
    saveRuntimeState('routine', { conversation_id: null, conversation_tokens: 0 });
    appendLog(RESET_MARKER);
    const resetNotice = '已开启全新对话：之前的聊天上下文已经清空。长期记忆档案仍然保留，如果要删掉某条长期记忆，直接告诉我就好。';
    if (from_user_id && context_token) {
      await sendWechatReply(from_user_id, context_token, resetNotice, config);
    }
    console.log('[会话已重置] 用户请求清除上下文。');
    console.log('====================================================\n');
    return null;
  }

  if (UPGRADE_COMMAND.test(message_text)) {
    const upgradeNotice = '⚙️ 微信里的一键升级已经关闭。需要更新时，请在服务器上更新代码后重启服务。';
    if (from_user_id && context_token) {
      await sendWechatReply(from_user_id, context_token, upgradeNotice, config);
    }
    console.log('[升级指令] 微信一键升级已关闭，已提示用户。');
    console.log('====================================================\n');
    return null;
  }

  const botsDir = path.dirname(botRoot);
  const numbered = (config.digest_style || (MEMORY_REVIEW ? 'numbered' : 'plain')) !== 'plain';
  let memoryCommand = (MEMORY_REVIEW || MANAGED) && numbered ? parseMemoryCommand(message_text) : null;
  let showBot = null;
  if (memoryCommand?.type === 'show') {
    showBot = memoryCommand.name ? resolveBotName(memoryCommand.name, botsDir, config) : path.basename(botRoot);
    if (!showBot) memoryCommand = null;
  }
  if (memoryCommand && MANAGED) {
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const file = path.join(dataDir, 'requests', `${id}.json`);
    try {
      cleanOldRequests();
      writeJsonAtomic(file, { id, type: memoryCommand.type, bot: showBot, items: memoryCommand.items, scope: memoryCommand.scope, from_user_id, context_token, at: Date.now() });
      console.log(`[管理指令] ${memoryCommand.type === 'show' ? '查看改动' : '撤销'}：已交给管理服务`);
      setTimeout(() => {
        if (!fs.existsSync(file)) return;
        fs.rmSync(file, { force: true });
        sendWechatReply(from_user_id, context_token, '这条指令暂时没人处理（管理服务没在运行），管理员会收到告警。稍后再发一次试试。', config)
          .catch((err) => console.error('[回复管理指令失败]:', err.message));
      }, REQUEST_WAIT_MS).unref();
    } catch (err) {
      console.error('[管理指令转交失败]:', err.message);
      if (from_user_id && context_token) await sendWechatReply(from_user_id, context_token, '这条指令没有转交成功，原因记在日志里了，稍后再试一次。', config);
    }
    console.log('====================================================\n');
    return null;
  }
  if (memoryCommand) {
    let reply;
    try {
      reply = memoryCommand.type === 'show'
        ? showChanges({ botsDir, bot: showBot })
        : undoItems(memoryCommand.items, { botsDir, scope: memoryCommand.scope });
      console.log(`[记忆命令] ${memoryCommand.type === 'show' ? '查看改动' : '撤销'}：已处理`);
    } catch (err) {
      console.error('[记忆命令失败]:', err.message);
      reply = '这条记忆命令没有执行成功，原因记在日志里了，稍后再试一次。';
    }
    if (from_user_id && context_token) {
      await sendWechatReply(from_user_id, context_token, reply, config);
    }
    console.log('====================================================\n');
    return null;
  }

  const userNickname = config.user_nickname || '主人';
  const botName = config.bot_name || '小助理';
  const personaDesc = config.persona_description || `【${botName}】`;
  const forbiddenPrompt = config.forbidden_persona ? `严禁称呼用户为“${config.forbidden_persona}”。` : '';

  const coolingSeconds = pushRateLimiter.isCoolingDown();
  const hasBackground = backgroundTasks.size > 0;
  if ((hasBackground || coolingSeconds > 0) && STATUS_QUESTION.test(message_text.trim())) {
    let statusReply = '';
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
    if (from_user_id && context_token) {
      await sendWechatReply(from_user_id, context_token, statusReply, config);
    }
    appendLog(`AI回复(状态): ${statusReply}`);
    console.log('====================================================\n');
    return null;
  }

  const taskKey = `${from_user_id}:${message_text.trim()}`;
  const taskLabel = `任务#${crypto.createHash('sha1').update(taskKey).digest('hex').slice(0, 8)}`;
  if (activeBackgroundTasks.has(taskKey)) {
    console.log(`[防重幂等拦截]: 任务正在后台运行中，跳过重复拉起: ${taskLabel}`);
    const dupNotice = `${userNickname}，该任务已经在后台全力运转中啦，请稍候片刻，处理完成后【${botName}】会第一时间主动发给您～`;
    if (from_user_id && context_token) {
      await sendWechatReply(from_user_id, context_token, dupNotice, config);
      await sendWechatTyping(from_user_id, context_token, 2, config);
    }
    console.log('====================================================\n');
    return null;
  }

  let brain = 'agy';
  if (menuChoice || (brainCmd && brainCmd.kind !== 'once')) {
    const reply = await brainCommandReply(brainCmd, menuChoice, config);
    appendLog(`AI回复(实时): ${reply}`);
    if (context_token) await sendWechatReply(from_user_id, context_token, reply, config);
    console.log('====================================================\n');
    return null;
  }
  if (config.codex_brain) {
    const parts = Array.isArray(task.parts) && task.parts.length ? task.parts : [message_text];
    if (parts.some((p) => parseBrainCommand(p)?.kind === 'once') || loadRuntimeState('brain').mode === 'codex') brain = 'codex';
  }

  if (from_user_id && context_token) {
    await sendWechatTyping(from_user_id, context_token, 1, config);
  }

  console.log(brain === 'codex' ? '[GPT 思考中...]' : '[Antigravity 思考中...]');
  const useMainConversation = !mainConversationBusy;
  const generation = mainConversationGeneration;
  const routineState = useMainConversation ? loadRuntimeState('routine') : {};
  let currentConvId = useMainConversation ? routineState.conversation_id || null : null;
  const sideEpoch = mainBusyEpoch;
  const useSide = !useMainConversation && sideConversation.epoch === sideEpoch
    && sideConversation.generation === generation && !sideConversation.running;
  if (!useMainConversation) {
    if (useSide) {
      currentConvId = sideConversation.id;
      sideConversation.running = true;
    }
    console.log(currentConvId
      ? '[会话占用] 主会话正被后台任务使用，本条消息接着用这段时间的临时会话。'
      : '[会话占用] 主会话正被后台任务使用，本条消息开临时会话处理（这段时间后面的消息接着用它）。');
  }
  const rotateReason = useMainConversation && brain !== 'codex' ? conversationRotationReason(routineState, currentConvId) : null;
  if (rotateReason) {
    console.log(`[会话轮换] ${rotateReason}，这条消息开新会话（最近的聊天和长期记忆照常带上）。`);
    currentConvId = null;
  }
  let codexState = {};
  if (brain === 'codex') {
    codexState = useMainConversation ? loadRuntimeState('codex') : {};
    currentConvId = useMainConversation ? codexState.conversation_id || null : null;
    const codexTokens = Number(codexState.conversation_tokens) || 0;
    const codexIdle = Date.now() - (Number(codexState.last_used_at) || Number(codexState.conversation_started_at) || Date.now());
    const codexRotate = !currentConvId ? null
      : (Number(codexState.conversation_started_at) || 0) < lastRotationBoundary() ? '已经过了凌晨整理记忆的时间'
        : codexTokens > CODEX_ROTATE_TOKENS ? `GPT 会话已经有 ${(codexTokens / 10000).toFixed(1)} 万 token`
          : codexIdle > CODEX_IDLE_ROTATE_MS ? `GPT 会话已经 ${(codexIdle / 3600_000).toFixed(1)} 小时没用了` : null;
    if (codexRotate) {
      console.log(`[会话轮换] ${codexRotate}，这条消息开新的 GPT 会话（最近的聊天和长期记忆照常带上）。`);
      currentConvId = null;
    }
  }
  const memorySection = loadBotMemory(message_text, botRoot);
  const freshRecent = getRecentChatContext(5, { fullReplies: FULL_REPLIES_ON_NEW_SESSION, botRoot });
  const recentChatSection = currentConvId ? getRecentChatContext(5, { botRoot }) : freshRecent;
  const promptHead = `[系统备注：当前微信对话用户为【${userNickname}】，助手身份为${personaDesc}。在所有回复中直接称呼用户为“${userNickname}”。${forbiddenPrompt}严禁修改全局AGENTS.md。若用户要求记住什么，按规则第 8 节记：每次聊天都用得上的写进 MEMORY.md（不超过 ${MEMORY_MAX_CHARS} 字），某个领域的结论写进 data/memory/topics/ 对应专题（每本不超过 ${TOPIC_MAX_CHARS} 字），资料原文放 data/memory/library/；同一件事改原来那一条，不要另加一条。]${memorySection}`;
  const promptTail = `\n[微信用户 ${userNickname}]: ${message_text}`;
  const codexSkills = brain === 'codex' ? codexSkillsIndex() : '';
  const memoryHash = crypto.createHash('sha1').update(memorySection).digest('hex').slice(0, 16);
  const codexResume = brain === 'codex' && Boolean(currentConvId);
  const memoryChanged = codexResume && codexState.memory_hash !== memoryHash;
  const codexResumeHead = `[系统备注：接着上面的对话。微信用户仍是【${userNickname}】，你的身份仍是${personaDesc}，直接称呼用户为“${userNickname}”。${forbiddenPrompt}要记东西照规则第 8 节记。]${memoryChanged ? `\n[记忆有更新，以下面这份为准]${memorySection}` : ''}`;
  const fullMessage = codexResume ? `${codexResumeHead}${recentChatSection}${promptTail}` : `${promptHead}${codexSkills}${recentChatSection}${promptTail}`;
  const freshMessage = `${promptHead}${codexSkills}${freshRecent}${promptTail}`;
  if (codexResume) console.log(`[GPT 接着聊] 记忆${memoryChanged ? '有更新，这次带上' : '没变，不重复发'}（这条提示词 ${[...fullMessage].length} 字）`);

  const rememberConversation = (res) => {
    if (!useMainConversation) return;
    if (generation !== mainConversationGeneration) {
      if (res.conversationId && res.conversationId !== currentConvId) console.log('[会话已重置] 任务期间用户重置了会话，不再回写这次的会话 ID。');
      return;
    }
    const patch = {};
    const baseConv = res.previousConversationId !== undefined ? res.previousConversationId : currentConvId;
    if (res.conversationId && res.conversationId !== baseConv) Object.assign(patch, { conversation_id: res.conversationId, conversation_started_at: Date.now() });
    if (Number.isFinite(res.contextTokens)) patch.conversation_tokens = res.contextTokens;
    if (res.brain === 'codex') Object.assign(patch, { memory_hash: memoryHash, last_used_at: Date.now() });
    if (!Object.keys(patch).length) return;
    saveRuntimeState(res.brain === 'codex' ? 'codex' : 'routine', patch);
    if (patch.conversation_id) console.log(`[已持久化${res.brain === 'codex' ? ' GPT' : ''}会话记忆 ID]: ${res.conversationId}`);
  };
  const withConversationNotice = (res, text) => (res.resumeFailed ? `${text}\n\n${CONVERSATION_LOST_NOTICE}` : text);

  activeBackgroundTasks.add(taskKey);
  const startedAt = Date.now();
  const replyTagsFile = newReplyTagsFile(botRoot);

  const codexQuotaFallback = async (win) => {
    const q = loadRuntimeState('codex_quota');
    const w = win || [q.secondary, q.primary].find((x) => x && quotaPct(x) >= 100 && Number(x.resets_at) * 1000 > Date.now()) || null;
    const when = w ? bjWhen(w.resets_at) : '';
    const switched = loadRuntimeState('brain').mode === 'codex';
    if (switched) saveRuntimeState('brain', { mode: 'agy', changed_at: Date.now(), quota_off_at: Date.now() });
    console.log(`[GPT 额度用完] 这条改用 Antigravity${switched ? '，GPT 模式也切回去了' : ''}`);
    const agyState = useMainConversation ? loadRuntimeState('routine') : {};
    let agyConv = useMainConversation ? agyState.conversation_id || null : null;
    if (agyConv && conversationRotationReason(agyState, agyConv)) agyConv = null;
    const note = '\n[系统备注：主人这条本来要交给 GPT，但 GPT 的额度用完了，这条由你直接回答；不要去找别的模型或 GPT 代答，也不用提额度的事（系统会在回复末尾说明）。]';
    const res = await runAgent(`${promptHead}${agyConv ? getRecentChatContext(5, { botRoot }) : freshRecent}${note}${promptTail}`, agyConv, `${promptHead}${freshRecent}${note}${promptTail}`, replyTagsFile);
    return {
      ...res,
      previousConversationId: agyConv,
      notice: `（GPT 额度用完了${when ? `，${when} 恢复` : ''}。这条先用默认大脑回答${switched ? '，也已经切回默认大脑' : ''}；${when ? '恢复以后' : '过一阵'}说「切到 GPT」再用。）`,
    };
  };

  let agentPromise;
  if (brain !== 'codex') {
    agentPromise = runAgent(fullMessage, currentConvId, freshMessage, replyTagsFile);
  } else if (codexQuotaExhausted()) {
    agentPromise = codexQuotaFallback(codexQuotaExhausted());
  } else {
    codexBusy++;
    agentPromise = runCodex(fullMessage, currentConvId, freshMessage, replyTagsFile)
      .catch((err) => (err.agentFailure === 'quota' ? codexQuotaFallback(null) : Promise.reject(err)))
      .finally(() => {
        codexBusy--;
        try { saveRuntimeState('brain', { last_used_at: Date.now() }); } catch {}
      });
  }
  if (useSide) {
    const releaseSide = (res) => {
      if (sideConversation.epoch !== sideEpoch || sideConversation.generation !== generation) return;
      sideConversation.running = false;
      if (res?.conversationId && res.brain !== 'codex') sideConversation.id = res.conversationId;
    };
    agentPromise.then(releaseSide, () => releaseSide(null));
  }

  let softTimer = null;
  const softTimeoutPromise = new Promise((resolve) => {
    softTimer = setTimeout(() => {
      resolve({ isSlowTask: true });
    }, SOFT_TIMEOUT_MS);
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

  let backgroundDone = null;
  if (!raceResult.isSlowTask) {
    clearTimeout(softTimer);
    activeBackgroundTasks.delete(taskKey);

    let plainReply = '';
    let rawReply = '';
    if (raceResult.err) {
      console.error('[runAgent 异常]:', raceResult.err.message);
      plainReply = raceResult.err.agentFailure === 'auth'
        ? agentLoginNotice(botName)
        : raceResult.err.agentFailure === 'agy_quota'
          ? agyQuotaNotice(raceResult.err.agyQuota, config)
          : raceResult.err.agentFailure === 'model'
            ? modelUnavailableNotice(raceResult.err.chosenModel?.name || '选的模型')
            : withModelHint(raceResult.err.agentFailure === 'timeout'
              ? timeoutNotice(userNickname, AGENT_TIMEOUT_MS)
              : formatFriendlyError(raceResult.err, botName, userNickname), raceResult.err);
    } else {
      rawReply = raceResult.res.reply;
      plainReply = rawReply;
      rememberConversation(raceResult.res);
    }

    if (!plainReply || !plainReply.trim()) {
      plainReply = '收到你的消息了，正在处理中。';
    }
    if (raceResult.res) {
      plainReply = withConversationNotice(raceResult.res, plainReply);
    }

    plainReply = withReplyTags(raceResult.res?.tags || raceResult.err?.tags, plainReply);
    if (raceResult.res?.notice) plainReply = `${plainReply.trimEnd()}\n\n${raceResult.res.notice}`;
    console.log(`[${brain === 'codex' ? 'GPT' : 'Antigravity'} 回复]: ${describeText(plainReply)}`);

    if (from_user_id && context_token) {
      await deliverResultToWechat(from_user_id, context_token, plainReply, rawReply, false, message_text);
      await sendWechatTyping(from_user_id, context_token, 2, config);
    }
  } else {
    console.log(`⏳ [任务处理中 (>${SOFT_TIMEOUT_MS / 1000}s)，转入后台异步托管]: ${taskLabel}`);
    if (useMainConversation) {
      mainConversationBusy = true;
      mainBusyEpoch++;
      resetSideConversation(mainBusyEpoch);
    }
    backgroundTasks.set(taskKey, startedAt);

    const handoverNotice = `${userNickname}，这个要多花点时间，${botName}在后台接着弄，好了马上发你～`;
    if (from_user_id && context_token) {
      try {
        await sendWechatReply(from_user_id, context_token, handoverNotice, config);
        await sendWechatTyping(from_user_id, context_token, 2, config);
        appendLog(`[后台接管预告]: ${handoverNotice}`);
        console.log('✅ [已向微信下发后台接管预告 (第 1 条消息)]');
      } catch (e) {
        console.warn('[发送接管预告异常]:', e.message);
      }
    }

    let pingsSent = 0;
    const pingTimer = PROGRESS_PING_MAX > 0 ? setInterval(async () => {
      if (pingsSent >= PROGRESS_PING_MAX) return clearInterval(pingTimer);
      pingsSent++;
      const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
      const text = withReplyTags(peekReplyTags(replyTagsFile), `${userNickname}，还在做，已经 ${minutes} 分钟了，好了马上发你～`);
      try {
        await pushRateLimiter.acquirePermission();
        const latestConfig = loadConfig();
        await sendWechatReply(latestConfig.authorized_user_id || from_user_id, context_token || loadRuntimeState('forwarder').last_context_token, text, latestConfig);
        appendLog(`[后台进度]: ${text}`);
        console.log(`⏳ [已报进度 ${pingsSent}/${PROGRESS_PING_MAX}]: ${minutes} 分钟`);
      } catch (e) {
        console.warn('[后台进度没发出去，这个任务不再报进度]:', e.message);
        clearInterval(pingTimer);
      }
    }, PROGRESS_PING_MS) : null;
    const stopPings = () => { if (pingTimer) clearInterval(pingTimer); };

    backgroundDone = agentPromise
      .then(async (agentRes) => {
        stopPings();
        try {
          console.log(`\n🎉 [后台长任务执行成功]: ${taskLabel}`);
          const rawReply = agentRes.reply;
          rememberConversation(agentRes);

          const latestConfig = loadConfig();
          const toUser = latestConfig.authorized_user_id || from_user_id;
          const targetToken = context_token || loadRuntimeState('forwarder').last_context_token;

          const headerPrefix = `🔔 【后台任务完成通知】\n${userNickname}，您交办的长任务已全部处理完成：\n\n`;
          let finalReply = withReplyTags(agentRes.tags, headerPrefix + withConversationNotice(agentRes, rawReply));
          if (agentRes.notice) finalReply = `${finalReply.trimEnd()}\n\n${agentRes.notice}`;

          await deliverResultToWechat(toUser, targetToken, finalReply, rawReply, true, message_text);
          console.log('✅ [后台长任务结果已成功推送至微信 (第 2 条消息)]\n');
        } catch (postErr) {
          console.error('[后台任务结果交付异常]:', postErr.message);
        } finally {
          activeBackgroundTasks.delete(taskKey);
        }
      })
      .catch(async (execErr) => {
        stopPings();
        try {
          console.error(`❌ [后台长任务执行异常]: ${taskLabel}`, execErr.message);
          const latestConfig = loadConfig();
          const toUser = latestConfig.authorized_user_id || from_user_id;
          const targetToken = context_token || loadRuntimeState('forwarder').last_context_token;

          const errorNotice = execErr.agentFailure === 'auth'
            ? `🔔 【后台任务执行提醒】\n${userNickname}，${agentLoginNotice(botName)}`
            : execErr.agentFailure === 'agy_quota'
              ? `🔔 【后台任务执行提醒】\n${agyQuotaNotice(execErr.agyQuota, latestConfig)}`
              : execErr.agentFailure === 'model'
                ? `🔔 【后台任务执行提醒】\n${modelUnavailableNotice(execErr.chosenModel?.name || '选的模型')}`
                : withModelHint(execErr.agentFailure === 'timeout'
                  ? `🔔 【后台任务执行提醒】\n${timeoutNotice(userNickname, AGENT_TIMEOUT_MS)}`
                  : `🔔 【后台任务执行提醒】\n${formatFriendlyError(execErr, botName, userNickname)}`, execErr);
          await deliverResultToWechat(toUser, targetToken, withReplyTags(execErr.tags, errorNotice), '', true, message_text);
        } catch (postErr) {
          console.error('[后台异常通知发送失败]:', postErr.message);
        } finally {
          activeBackgroundTasks.delete(taskKey);
        }
      })
      .finally(() => {
        backgroundTasks.delete(taskKey);
        if (useMainConversation) {
          mainConversationBusy = false;
          resetSideConversation(-1);
        }
      });
  }

  console.log('====================================================\n');
  return backgroundDone ? { background: backgroundDone } : null;
}

const inFlightMessageIds = new Set();
let pumping = false;

function isHandled(messageId) {
  return (loadRuntimeState('routine').recent_handled_ids || []).includes(messageId);
}

function rememberHandled(messageId) {
  const handled = loadRuntimeState('routine').recent_handled_ids || [];
  if (handled.includes(messageId)) return;
  saveRuntimeState('routine', { recent_handled_ids: [...handled, messageId].slice(-500) });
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
      if (activeAgents < MAX_ACTIVE_AGENTS) {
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

      const claimed = [];
      for (const fileName of files) {
        const messageId = messageIdFromFileName(fileName);
        let claimedPath = null;
        let task;
        try {
          claimedPath = claimInbox(fileName);
          task = JSON.parse(fs.readFileSync(claimedPath, 'utf-8'));
        } catch (err) {
          console.error(`[收件箱] 无法读取 ${fileName}，移到 failed/:`, err.message);
          skipped.add(fileName);
          try { failInbox(fileName, claimedPath ? 'processing' : 'pending'); } catch {}
          raiseAlert('message_failed', `收件箱里有一条消息文件读不出来（${fileName}），已移到 failed/`);
          continue;
        }
        if (isHandled(messageId)) {
          console.log(`[去重] 消息 ${messageId} 已经处理过，跳过。`);
          finishInbox(claimedPath);
          continue;
        }
        claimed.push({ messageId, claimedPath, task });
      }
      if (!claimed.length) continue;

      for (const c of claimed) inFlightMessageIds.add(c.messageId);
      const complete = () => {
        for (const c of claimed) {
          rememberHandled(c.messageId);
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
        if (result && result.background) {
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
          if (outcome === 'failed') {
            raiseAlert('message_failed', `一条消息处理 3 次都失败，已移到 failed/（${c.messageId}）：${err.message}`);
          }
        }
      }
    }
  } finally {
    pumping = false;
  }
}

async function checkCodexIdle() {
  let config;
  try { config = loadConfig(); } catch { return; }
  if (!config.codex_brain) return;
  const minutes = Number(config.codex_idle_minutes ?? process.env.ROUTINE_CODEX_IDLE_MINUTES ?? 30);
  if (!(minutes > 0)) return;
  const st = loadRuntimeState('brain');
  if (st.mode !== 'codex') return;
  if (codexBusy > 0 || inFlightMessageIds.size > 0 || listPending().length > 0) return;
  const last = Math.max(Number(st.last_used_at) || 0, Number(st.changed_at) || 0);
  if (Date.now() - last < minutes * 60_000) return;
  saveRuntimeState('brain', { mode: 'agy', changed_at: Date.now(), auto_off_at: Date.now() });
  const span = minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
  const text = `好一阵（${span}）没用 GPT 了，已经自动切回默认大脑，省点 GPT 额度。要接着用就说「切到 GPT」。`;
  console.log(`[切换大脑] ${span}没用 GPT，自动切回 Antigravity`);
  appendLog(`AI回复(系统): ${text}`);
  const to = config.authorized_user_id;
  const token = loadRuntimeState('forwarder').last_context_token;
  if (!to || !token) return;
  try {
    await pushRateLimiter.acquirePermission();
    await sendWechatReply(to, token, text, config);
  } catch (err) {
    console.warn('[切换大脑] 自动切回的提醒没发出去:', err.message);
  }
}

const CLEANUP_AT_MINUTES = 280;
function runSessionCleanup() {
  let config = {};
  try { config = loadConfig(); } catch {}
  const r = cleanupOldSessions({
    botRoot,
    home: process.env.HOME || '',
    codexHome: config.codex_brain && process.env.CLAWBOT_CODEX_HOME ? CODEX_HOME_DIR : '',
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

const server = http.createServer(async (req, res) => {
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
    const expectedKey = config.webhook_key;

    const authHeader = req.headers['authorization'] || '';
    const keyHeader = req.headers['x-webhook-key'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : keyHeader.trim();

    if (expectedKey && token !== expectedKey) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized: invalid webhook key' }));
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });

    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const { from_user_id, message_text, context_token, message_id } = payload;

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

        pumpInbox().catch((err) => {
          console.error('[收件箱处理异常]:', err);
        });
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
  if (requeued > 0) {
    console.log(`[收件箱] 上次有 ${requeued} 条消息没处理完，已放回队列重新处理。`);
  }
  const pump = () => pumpInbox().catch((err) => console.error('[收件箱处理异常]:', err));
  pump();
  setInterval(pump, 1000);
  setInterval(() => checkCodexIdle().catch((err) => console.error('[切换大脑] 检查出错:', err.message)), Number(process.env.ROUTINE_CODEX_IDLE_CHECK_MS) || 60_000);
  scheduleSessionCleanup();
  if (process.env.ROUTINE_SESSION_CLEANUP_ON_START === '1') setTimeout(() => { try { runSessionCleanup(); } catch (err) { console.warn('[会话清理] 出错:', err.message); } }, 3000);
});
