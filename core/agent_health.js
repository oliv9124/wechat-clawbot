import fs from 'node:fs';
import path from 'node:path';
import { loadRuntimeState, saveRuntimeState, writeJsonAtomic } from './wechat_reply.js';

/**
 * 智能体（agy）调用结果：判断每次调用成功还是失败、失败属于哪一类，并记下来，供 clawbot-monitor 告警。
 * 每个进程写自己的文件：data/state/agent_routine.json、data/state/agent_scheduler.json。
 * 只记时间、类型和一句简短的原因，不记 prompt、消息或回复内容。
 */

// agy 登录失效时不会马上报错：它打印 Google 登录链接，等 60 秒授权，然后以退出码 1 结束，
// 输出里 status 为 ERROR、error 为 "authentication failed or timed out"
const AUTH_PATTERN = /Waiting for authentication|authentication (failed|timed out|interrupted)|paste the authorization code|accounts\.google\.com\/o\/oauth2/i;

/**
 * 判断一次 agy 调用的结果（参数就是 execFile 回调的 error、stdout、stderr）。
 * 返回 { ok, kind: 'auth' | 'timeout' | 'error', reason, json, warning }；json 是解析出来的输出（不是 JSON 时为 null）。
 */
export function agentOutcome(error, stdout, stderr) {
  let json = null;
  try { json = JSON.parse(String(stdout || '').trim()); } catch {}
  if (!error && json?.status !== 'ERROR') return { ok: true, json };
  // 退出码 0、状态 ERROR，但已经给出了回复：照常用这条回复，只把提示记下来。
  // 例如会话里之前有一条回复被 Google 内容安全过滤拦过，之后这个会话每次都会带着"blocked by content safety filters"
  if (!error && String(json?.response || '').trim() && !AUTH_PATTERN.test(String(json?.error || ''))) {
    return { ok: true, json, warning: String(json.error || '状态 ERROR').split('\n')[0].slice(0, 120) };
  }
  if (AUTH_PATTERN.test(`${stderr || ''}\n${json?.error || ''}`)) {
    return { ok: false, kind: 'auth', reason: 'agy 在等 Google 重新授权（登录失效）', json };
  }
  if (error && (error.killed || error.signal === 'SIGTERM')) return { ok: false, kind: 'timeout', reason: '超时没有完成', json };
  const last = String(json?.error || stderr || '').trim().split('\n').filter(Boolean).pop() || '';
  const code = error ? `退出码 ${error.code ?? error.signal ?? '未知'}` : '返回状态 ERROR';
  return { ok: false, kind: 'error', reason: `${code}${last ? `：${last.slice(0, 100)}` : ''}`, json };
}

// proc：'routine' 或 'scheduler'，各写各的文件，两个进程不会互相覆盖
export function recordAgentResult(proc, outcome, botRoot = process.cwd()) {
  try {
    const name = `agent_${proc}`;
    const now = Date.now();
    const useCwd = path.resolve(botRoot) === path.resolve(process.cwd());
    if (useCwd) {
      if (outcome.ok) {
        saveRuntimeState(name, { last_ok_at: now, fail_streak: 0 });
        return;
      }
      saveRuntimeState(name, {
        last_fail_at: now,
        fail_streak: (loadRuntimeState(name).fail_streak || 0) + 1,
        last_error_kind: outcome.kind,
        last_error: outcome.reason,
        ...(outcome.kind === 'auth' ? { auth_failed_at: now } : {}),
      });
      return;
    }
    const targetPath = path.join(botRoot, 'data', 'state', `${name}.json`);
    let prev = {};
    try {
      prev = JSON.parse(fs.readFileSync(targetPath, 'utf-8')) || {};
    } catch {}
    const next = outcome.ok
      ? { ...prev, last_ok_at: now, fail_streak: 0 }
      : {
          ...prev,
          last_fail_at: now,
          fail_streak: (Number(prev.fail_streak) || 0) + 1,
          last_error_kind: outcome.kind,
          last_error: outcome.reason,
          ...(outcome.kind === 'auth' ? { auth_failed_at: now } : {}),
        };
    writeJsonAtomic(targetPath, next);
  } catch (e) {
    console.error('[记录智能体调用结果失败]:', e.message);
  }
}

// 提示词从标准输入交给 agy（--input-format stream-json），不放在命令行参数里：
// 命令行参数本机任何账号都能从 /proc 读到，而提示词里有聊天内容和记忆。
// 输出也换成 stream-json：最后一条 result 事件，就是原来 --output-format json 打印的那个对象。
export const AGY_STREAM_ARGS = ['--input-format', 'stream-json', '--output-format', 'stream-json'];

export function agyInputLine(promptText) {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: promptText }] } })}\n`;
}

// 从 stream-json 输出里取最后一条 result 事件，换成原来 json 输出的文本；没有 result 事件时返回空串
export function agyResultText(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const ev = JSON.parse(lines[i]);
      if (ev?.event === 'result' && ev.result) return JSON.stringify(ev.result);
    } catch {}
  }
  return '';
}

// 这次调用里最后一次请求模型时带了多少上下文（未缓存的输入 + 命中缓存的输入），就是会话现在有多大；取不到返回 null
export function agyContextTokens(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let ev;
    try { ev = JSON.parse(lines[i]); } catch { continue; }
    const u = ev?.event === 'step_update' ? ev.step_update?.usage : null;
    if (u && Number.isFinite(u.input_tokens)) return u.input_tokens + (Number(u.cache_read_tokens) || 0);
  }
  return null;
}

// stream-json 调用的结果：判断方式和 agentOutcome 一样；另外正常退出却没有 result 事件也算失败（不能把事件流当回复发出去）
export function agyOutcome(error, stdout, stderr) {
  const outcome = agentOutcome(error, agyResultText(stdout), stderr);
  if (outcome.ok && !outcome.json) return { ok: false, kind: 'error', reason: 'agy 没有给出结果', json: null };
  return outcome;
}
