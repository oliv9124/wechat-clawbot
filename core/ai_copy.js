import { execFile } from 'node:child_process';
import path from 'node:path';
import { loadConfig } from './wechat_reply.js';
import { AGY_STREAM_ARGS, agyInputLine, agyOutcome, recordAgentResult } from './agent_health.js';
import { BRAIN_ADAPTERS, agyAdapter, getBrainAdapter, listBrainAdapters } from './brains/index.js';
import { defaultBrainId, readRawBotConfig } from './routine/commands.js';
import { readStateAt, writeStateAt } from './routine/delivery.js';

const DEFAULT_AI_COPY_TIMEOUT_MS = Number(process.env.AI_COPY_TIMEOUT_MS) || 90_000;

function resolveTimeoutMs(timeoutMs, env) {
  if (Number(timeoutMs) > 0) return Number(timeoutMs);
  return Number(env?.AI_COPY_TIMEOUT_MS || process.env.AI_COPY_TIMEOUT_MS) || DEFAULT_AI_COPY_TIMEOUT_MS;
}

function recordSchedulerOutcome(outcome, botRoot) {
  if (path.resolve(botRoot) === path.resolve(process.cwd())) {
    recordAgentResult('scheduler', outcome);
    return;
  }
  try {
    const now = Date.now();
    if (outcome.ok) {
      writeStateAt('agent_scheduler', { last_ok_at: now, fail_streak: 0 }, botRoot);
      return;
    }
    const prev = readStateAt('agent_scheduler', botRoot);
    writeStateAt('agent_scheduler', {
      last_fail_at: now,
      fail_streak: (Number(prev?.fail_streak) || 0) + 1,
      last_error_kind: outcome.kind,
      last_error: outcome.reason,
      ...(outcome.kind === 'auth' ? { auth_failed_at: now } : {}),
    }, botRoot);
  } catch (e) {
    console.error('[记录智能体调用结果失败]:', e.message);
  }
}

function runAgyCopy(fullPrompt, { exe, botRoot, timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    const args = ['--dangerously-skip-permissions', ...AGY_STREAM_ARGS];
    const child = execFile(
      exe,
      args,
      {
        cwd: botRoot,
        timeout: timeoutMs,
        env,
        maxBuffer: 5 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const outcome = agyOutcome(err, stdout, stderr);
        recordSchedulerOutcome(outcome, botRoot);
        if (!outcome.ok) {
          const reason = outcome.kind === 'timeout' ? `超过 ${Math.round(timeoutMs / 1000)} 秒没完成` : outcome.reason;
          console.warn(`[AI 文案生成失败]: ${reason}，改用预设文案`);
          return reject(new Error(`AI 文案生成失败：${reason}`));
        }
        const text = String(outcome.json.response || '').trim();
        if (text) return resolve(text);
        reject(new Error('Empty AI response'));
      }
    );
    child.stdin.on('error', () => {});
    child.stdin.end(agyInputLine(fullPrompt));
  });
}

function selectFallbackAdapter(rawConfig, defId, env) {
  const configured = getBrainAdapter(defId);
  if (configured && configured.isAvailable({ env })) return configured;
  const allowedAvailable = listBrainAdapters(rawConfig).find((a) => a.isAvailable({ env }));
  if (allowedAvailable) return allowedAvailable;
  if (!Array.isArray(rawConfig?.allowed_brains)) {
    const anyAvailable = Object.values(BRAIN_ADAPTERS).find((a) => a.isAvailable({ env }));
    if (anyAvailable) return anyAvailable;
  }
  return configured || listBrainAdapters(rawConfig)[0] || agyAdapter;
}

export async function callAiCopy(promptText, {
  timeoutMs,
  botRoot = process.cwd(),
  env = process.env,
} = {}) {
  const effectiveTimeoutMs = resolveTimeoutMs(timeoutMs, env);
  const customCfg = path.resolve(botRoot) === path.resolve(process.cwd())
    ? null
    : path.join(botRoot, 'config.json');
  let config = {};
  try {
    config = loadConfig(customCfg);
  } catch {}
  const rawConfig = readRawBotConfig(botRoot);
  const defId = defaultBrainId(rawConfig);

  const userNickname = config.user_nickname || '主人';
  const botName = config.bot_name || '小助理';
  const forbiddenPrompt = config.forbidden_persona ? `严禁称呼用户为“${config.forbidden_persona}”。` : '';
  const personaPrefix = `【系统指令】：当前推送对象为【${userNickname}】，你的身份是专属助理【${botName}】。在文案中必须称呼用户为“${userNickname}”，语气自然亲切幽默，${forbiddenPrompt}严禁使用任何其他非指定称呼！\n\n`;
  const fullPrompt = personaPrefix + promptText;

  if (defId === 'agy' && agyAdapter.isAvailable({ env })) {
    const exe = env?.CLAWBOT_AGY_EXE || 'agy';
    return runAgyCopy(fullPrompt, { exe, botRoot, timeoutMs: effectiveTimeoutMs, env });
  }

  const adapter = selectFallbackAdapter(rawConfig, defId, env);
  const turnEnv = {
    ...env,
    ROUTINE_AGENT_TIMEOUT_MS: String(effectiveTimeoutMs),
  };

  let res;
  try {
    res = await adapter.runTurn({
      promptText: fullPrompt,
      botRoot,
      env: turnEnv,
      rawConfig,
      timeoutMs: effectiveTimeoutMs,
    });
  } catch (err) {
    const kind = err?.agentFailure === 'auth'
      ? 'auth'
      : err?.agentFailure === 'timeout'
        ? 'timeout'
        : 'error';
    const reason = kind === 'timeout'
      ? `超过 ${Math.round(effectiveTimeoutMs / 1000)} 秒没完成`
      : String(err?.message || 'unknown error').slice(0, 120);
    recordSchedulerOutcome({ ok: false, kind, reason }, botRoot);
    console.warn(`[AI 文案生成失败]: ${reason}，改用预设文案`);
    throw new Error(`AI 文案生成失败：${reason}`);
  }

  const text = String(res?.reply || '').trim();
  if (!text) {
    recordSchedulerOutcome({ ok: false, kind: 'error', reason: 'Empty AI response' }, botRoot);
    throw new Error('Empty AI response');
  }
  recordSchedulerOutcome({ ok: true }, botRoot);
  return text;
}
