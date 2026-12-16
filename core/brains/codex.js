import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describePath } from '../wechat_reply.js';
import { raiseAlert } from '../alert.js';
import { listCodexModels, chosenCodexModel, chosenEffort, isCodexModelError } from '../brain_menu.js';
import { readCodexLimits } from '../quota.js';
import {
  bjWhen,
  readStateAt,
  writeStateAt,
  isExecutableOnPath,
  newReplyTagsFile,
  takeReplyTags,
  extractMediaPaths,
  attachTurnMedia,
  lastRotationBoundary,
} from '../routine/delivery.js';

const CODEX_IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const CODEX_QUOTA_ERROR = /usage.?limit|hit your (usage )?limit|rate.?limit|too many requests|\b429\b|quota/i;

export const getCodexExe = (env = process.env) => env?.CLAWBOT_CODEX_EXE || 'codex';
export const getCodexHome = (botRoot = process.cwd(), env = process.env) =>
  env?.CLAWBOT_CODEX_HOME || path.join(env?.HOME || botRoot, '.codex');

export function codexWorkNote(botRoot = process.cwd()) {
  return `
[干活提示]
1. 画图、改照片都用你自带的生图工具（改照片时把主人发来的照片当参考图）。画好后系统会自动发给主人，回复里不用写路径。
2. clawbot-cap 这类命令要跑几十秒到几分钟：等它跑完、看到输出再决定下一步，没跑完就接着等，不要当成失败另想办法。
3. 做好的文件（Word、PDF、表格、视频等）放在你的文件夹里，回复里单独一行写 file:// 加完整路径，系统才会发给主人，比如 file://${botRoot}/data/docs/周报.docx
4. 写文章、写代码、做文档、写网页都自己直接做。做 PDF 照 documents 技能，发布网站照 website 技能。
5. 主人让你做新东西，就这次新做一份；文件夹里已有的文件（可能是默认大脑刚做的）不能当成你这次做好的。只有主人要"再发一次"以前的东西，才发旧文件。
`;
}

export const quotaPct = (w) => Math.round(Number(w?.used_percent) || 0);

export function codexRotationReason(codexState, currentConvId) {
  if (!currentConvId) return null;
  const rotateTokens = Number(process.env.ROUTINE_CODEX_ROTATE_TOKENS) || 60000;
  const idleRotateMs = (Number(process.env.ROUTINE_CODEX_IDLE_ROTATE_MINUTES) || 120) * 60_000;
  const codexTokens = Number(codexState?.conversation_tokens) || 0;
  const codexIdle = Date.now() - (Number(codexState?.last_used_at) || Number(codexState?.conversation_started_at) || Date.now());
  if ((Number(codexState?.conversation_started_at) || 0) < lastRotationBoundary()) return '已经过了凌晨整理记忆的时间';
  if (codexTokens > rotateTokens) return `GPT 会话已经有 ${(codexTokens / 10000).toFixed(1)} 万 token`;
  if (codexIdle > idleRotateMs) return `GPT 会话已经 ${(codexIdle / 3600_000).toFixed(1)} 小时没用了`;
  return null;
}

export function codexSkillsIndex(botRoot = process.cwd()) {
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
  return (lines.length ? `\n[可用技能：要用哪个，先读它的说明书，再照着做]\n${lines.join('\n')}\n` : '') + codexWorkNote(botRoot);
}

export function codexTokenInfo(threadId, codexHome = getCodexHome()) {
  const out = { context: 0, rateLimits: null };
  if (!threadId) return out;
  const ls = (p) => { try { return fs.readdirSync(p).sort(); } catch { return []; } };
  const base = path.join(codexHome, 'sessions');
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

export function codexTurnImage(threadId, sinceMs, { botRoot = process.cwd(), codexHome = getCodexHome(botRoot) } = {}) {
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
  if (threadId) scan(path.join(codexHome, 'generated_images', threadId));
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

export function noteCodexQuota(limits, botRoot = process.cwd()) {
  if (!limits || (!limits.primary && !limits.secondary)) return '';
  const quotaWeekWarn = String(process.env.ROUTINE_QUOTA_WEEK_WARN || '70,90').split(',').map(Number).filter((n) => n > 0).sort((a, b) => a - b);
  const quota5hWarn = Number(process.env.ROUTINE_QUOTA_5H_WARN) || 90;
  const quotaAdminWarn = Number(process.env.ROUTINE_QUOTA_ADMIN_WARN) || 80;
  const prev = readStateAt('codex_quota', botRoot);
  const week = limits.secondary || null;
  const h5 = limits.primary || null;
  const sameWeek = week && Math.abs(Number(week.resets_at) - Number(prev.week_resets_at || 0)) < 6 * 3600;
  const same5h = h5 && Math.abs(Number(h5.resets_at) - Number(prev.h5_resets_at || 0)) < 600;
  let weekWarned = sameWeek ? Number(prev.week_warned) || 0 : 0;
  let adminWarned = sameWeek ? Boolean(prev.week_admin_warned) : false;
  let h5Warned = same5h ? Boolean(prev.h5_warned) : false;
  const notes = [];
  const wp = quotaPct(week);
  const level = week ? [...quotaWeekWarn].reverse().find((l) => wp >= l) || 0 : 0;
  if (level > weekWarned) {
    notes.push(level >= quotaWeekWarn[quotaWeekWarn.length - 1]
      ? `GPT 本周额度已经用了 ${wp}%，快用完了，${bjWhen(week.resets_at)} 重置；用完会自动换回默认大脑`
      : `GPT 本周额度已经用了 ${wp}%，${bjWhen(week.resets_at)} 重置，省着点用`);
    weekWarned = level;
  }
  const hp = quotaPct(h5);
  if (h5 && hp >= quota5hWarn && !h5Warned) {
    if (!notes.length) notes.push(`GPT 这 5 小时的额度已经用了 ${hp}%，${bjWhen(h5.resets_at)} 恢复`);
    h5Warned = true;
  }
  if (week && wp >= quotaAdminWarn && !adminWarned) {
    raiseAlert('gpt_quota', `GPT 本周额度已用 ${wp}%，${bjWhen(week.resets_at)} 重置`);
    adminWarned = true;
  }
  writeStateAt('codex_quota', {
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
  }, botRoot);
  return notes.length ? `（提醒：${notes.join('；')}。）` : '';
}

export function codexQuotaExhausted(botRoot = process.cwd()) {
  const q = readStateAt('codex_quota', botRoot);
  const nowSec = Date.now() / 1000;
  return [q.secondary, q.primary].find((w) => w && quotaPct(w) >= 100 && Number(w.resets_at) > nowSec) || null;
}

export function codexQuotaReport(mode, botRoot = process.cwd()) {
  const q = readStateAt('codex_quota', botRoot);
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

export function codexQuotaNote(botRoot = process.cwd()) {
  const empty = codexQuotaExhausted(botRoot);
  if (empty) return `额度用完了，${bjWhen(empty.resets_at)} 恢复`;
  const w = readStateAt('codex_quota', botRoot).secondary;
  return w && Number(w.resets_at) * 1000 > Date.now() ? `本周额度用了 ${quotaPct(w)}%` : '';
}

let activeCodexRuns = 0;
export const codexActiveCount = () => activeCodexRuns;

export function runCodex(promptText, threadId = null, freshPrompt = null, tagsFile = null, {
  botRoot = process.cwd(),
  env = process.env,
} = {}) {
  const tagsPath = tagsFile || newReplyTagsFile(botRoot);
  try { fs.appendFileSync(tagsPath, 'GPT\n'); } catch {}
  const startedAt = Date.now();
  const exe = getCodexExe(env);
  const codexHome = getCodexHome(botRoot, env);
  const timeoutMs = Number(env?.ROUTINE_AGENT_TIMEOUT_MS || process.env.ROUTINE_AGENT_TIMEOUT_MS) || 60 * 60_000;
  let model = null;
  let effort = null;
  try {
    const st = readStateAt('brain', botRoot);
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
    activeCodexRuns++;
    const child = execFile(exe, args, {
      cwd: botRoot,
      timeout: timeoutMs,
      env: { ...env, CODEX_HOME: codexHome, CLAWBOT_REPLY_TAGS: tagsPath },
      maxBuffer: 50 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      activeCodexRuns--;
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
        let resetsAt = null;
        if (kind === 'quota') {
          try {
            const rl = codexTokenInfo(thread, codexHome).rateLimits;
            noteCodexQuota(rl, botRoot);
            const win = [rl?.secondary, rl?.primary].find((x) => x && Number(x.resets_at) * 1000 > Date.now());
            if (win) resetsAt = Number(win.resets_at) * 1000;
          } catch {}
        }
        if (threadId && kind === 'error') {
          console.warn(`[Codex] 会话 ${threadId} 接不上，开新会话重试`);
          return runCodex(freshPrompt || promptText, null, null, tagsPath, { botRoot, env })
            .then((res) => resolve({ ...res, resumeFailed: true, tags: [...new Set([...tags, ...(res.tags || [])])] }))
            .catch(reject);
        }
        console.error(`[Codex exec error]: ${kind} ${failure || tail || `exit ${error?.code ?? '-'}`}`);
        const err = new Error(`Codex processing failed: ${failure || tail || 'no reply'}`);
        err.agentFailure = kind;
        err.brain = 'codex';
        if (kind === 'quota') err.quota = { resetsAt };
        err.tags = tags;
        if (model) err.chosenModel = model;
        return reject(err);
      }
      let finalReply = reply;
      try {
        if (!extractMediaPaths(reply, botRoot).images.length) {
          const img = codexTurnImage(thread, startedAt, { botRoot, codexHome });
          if (img) {
            finalReply = `${reply}\nfile://${img}`;
            console.log(`[GPT 画的图] 回复里没带，自动补发：${describePath(img)}`);
          }
        }
      } catch (e) {
        console.warn(`[GPT 画的图] 没能补发：${e.message}`);
      }
      try { finalReply = attachTurnMedia(finalReply, startedAt, [], botRoot); } catch (e) { console.warn(`[补发] 没能补发：${e.message}`); }
      const info = codexTokenInfo(thread, codexHome);
      const context = info.context;
      if (usage) console.log(`[Codex 用量]: 会话累计输入 ${usage.input_tokens ?? '?'}（其中缓存 ${usage.cached_input_tokens ?? '?'}），输出 ${usage.output_tokens ?? '?'}；会话现在约 ${context} tokens`);
      let notice = '';
      try { notice = noteCodexQuota(info.rateLimits, botRoot); } catch (e) { console.warn(`[GPT 额度] 没记下：${e.message}`); }
      if (info.rateLimits) console.log(`[GPT 额度] 本周已用 ${quotaPct(info.rateLimits.secondary)}%，这 5 小时已用 ${quotaPct(info.rateLimits.primary)}%${notice ? '（这次提醒主人）' : ''}`);
      resolve({ reply: finalReply, conversationId: thread, contextTokens: context, tags, brain: 'codex', notice });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(promptText);
  });
}

export const codexAdapter = {
  id: 'codex',
  label: 'GPT',
  replyTag: 'GPT',
  stateName: 'codex',
  isAvailable: ({ env = process.env } = {}) => isExecutableOnPath(getCodexExe(env), env),
  listModels: ({ botRoot = process.cwd(), env = process.env } = {}) =>
    listCodexModels({ exe: getCodexExe(env), cwd: botRoot, env: { ...env, CODEX_HOME: getCodexHome(botRoot, env) } }),
  readQuota: ({ botRoot = process.cwd(), env = process.env } = {}) =>
    readCodexLimits({ exe: getCodexExe(env), cwd: botRoot, env: { ...env, CODEX_HOME: getCodexHome(botRoot, env) } }),
  runTurn: ({
    promptText,
    conversationId = null,
    freshPrompt = null,
    tagsFile = null,
    botRoot = process.cwd(),
    env = process.env,
  }) => runCodex(promptText, conversationId, freshPrompt, tagsFile, { botRoot, env }),
};
