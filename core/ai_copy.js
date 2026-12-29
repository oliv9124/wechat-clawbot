import { execFile } from 'node:child_process';
import path from 'node:path';
import { loadConfig } from './wechat_reply.js';
import { AGY_STREAM_ARGS, agyInputLine, agyOutcome, recordAgentResult } from './agent_health.js';
import { isModelSelectionError } from './brain_menu.js';
import { BRAIN_ADAPTERS, agyAdapter, getBrainAdapter, listBrainAdapters } from './brains/index.js';
import { classifyQuotaError, isBrainQuotaBlocked, recordBrainQuotaHit } from './brains/failover.js';
import { defaultBrainId, readRawBotConfig } from './routine/commands.js';
import { readStateAt, writeStateAt } from './routine/delivery.js';

const DEFAULT_AI_COPY_TIMEOUT_MS = Number(process.env.AI_COPY_TIMEOUT_MS) || 90_000;
export const DEFAULT_AI_COPY_MODEL = 'gemini-4-hydrogen-medium';

function resolveTimeoutMs(timeoutMs, env) {
  if (Number(timeoutMs) > 0) return Number(timeoutMs);
  return Number(env?.AI_COPY_TIMEOUT_MS || process.env.AI_COPY_TIMEOUT_MS) || DEFAULT_AI_COPY_TIMEOUT_MS;
}

function resolveAiCopyModel(model, env) {
  if (typeof model === 'string') return model.trim();
  const envVal = env?.CLAWBOT_AI_COPY_MODEL ?? process.env.CLAWBOT_AI_COPY_MODEL;
  if (typeof envVal === 'string') return envVal.trim();
  return DEFAULT_AI_COPY_MODEL;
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

function runAgyCopy(fullPrompt, { exe, model = DEFAULT_AI_COPY_MODEL, botRoot, timeoutMs, env, now = Date.now(), onQuotaFallback = null }) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const args = ['--dangerously-skip-permissions', ...(model ? ['--model', model] : []), ...AGY_STREAM_ARGS];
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
        const combinedDiag = `${stderr || ''}\n${stdout || ''}\n${outcome.reason || ''}`;
        if (!outcome.ok && model && isModelSelectionError(combinedDiag)) {
          const remainingMs = Math.max(15_000, timeoutMs - (Date.now() - startedAt));
          console.warn(`[AI 文案模型回退]: 指定轻量模型 ${model} 当前不可用，回退至账号默认模型重试`);
          runAgyCopy(fullPrompt, {
            exe,
            model: '',
            botRoot,
            timeoutMs: remainingMs,
            env,
            now: Date.now(),
            onQuotaFallback,
          }).then(resolve, reject);
          return;
        }
        const quotaHit = !outcome.ok
          ? classifyQuotaError(
              { message: combinedDiag, agentFailure: outcome.kind },
              'agy',
              now
            )
          : null;
        if (quotaHit) {
          recordBrainQuotaHit('agy', { hitAt: now, resetsAt: quotaHit.resetsAt, message: quotaHit.message }, botRoot, now);
          console.warn('[AI 文案熔断降级]: 默认大脑 (agy) 当轮触发额度限制，已记录冷却并降级至确定性文案');
          if (typeof onQuotaFallback === 'function') {
            return resolve(onQuotaFallback());
          }
        }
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

export function buildDeterministicCopyFallback(
  promptText,
  { fallbackText = null, userNickname = '主人', botName = '小助理' } = {}
) {
  if (typeof fallbackText === 'function') {
    const out = String(fallbackText() ?? '').trim();
    if (out) return out;
  } else if (Array.isArray(fallbackText) && fallbackText.length > 0) {
    const first = String(fallbackText[0] ?? '').trim();
    if (first) return first;
  } else if (typeof fallbackText === 'string' && fallbackText.trim()) {
    return fallbackText.trim();
  }

  const raw = String(promptText || '').trim();
  const scheduledMatch = raw.match(/约好这个时间收到一条消息，要求是：([^\n]+)/);
  if (scheduledMatch) {
    return `🔔 ${userNickname}，到点了：${scheduledMatch[1].trim()}\n（主大脑当前处于额度冷却期，已跳过自动联网生成；回我一句即可由备用大脑马上现查。）`;
  }

  const weatherMatch = raw.match(/天气数据[：:]\s*([^。\n]+)/) || raw.match(/播报[^：:\n]*天气[：:]\s*([^\n]+)/);
  if (weatherMatch) {
    return `🌤️ ${userNickname}，【${botName}】天气播报：${weatherMatch[1].trim()}。出门记得留意天气变化，祝今天顺顺利利～`;
  }

  const remindMatch = raw.match(/提醒[^，。\n]*?([^，。\n]{2,48})/);
  if (remindMatch) {
    let clause = remindMatch[1].trim();
    if (userNickname && clause.startsWith(userNickname)) {
      clause = clause.slice(userNickname.length).trim();
    }
    clause = clause.replace(/^该/, '是时候');
    if (clause) {
      return `🔔 ${userNickname}，【${botName}】温馨提醒：${clause}～`;
    }
  }

  const cleaned = raw
    .replace(/^你是[^，。\n]+[，。]\s*/u, '')
    .replace(/要求[：:][\s\S]*$/u, '')
    .replace(/文案[^。\n]*[。\n]?/gu, '')
    .replace(/直接输出[^\n]*$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);

  return cleaned
    ? `🔔 ${userNickname}，【${botName}】温馨提醒：${cleaned}`
    : `🔔 ${userNickname}，【${botName}】定时提醒到啦，记得劳逸结合、照顾好自己哦～`;
}

export async function callAiCopy(promptText, {
  timeoutMs,
  model,
  botRoot = process.cwd(),
  env = process.env,
  fallbackText = null,
  fallback = null,
  now = Date.now(),
} = {}) {
  const effectiveTimeoutMs = resolveTimeoutMs(timeoutMs, env);
  const effectiveModel = resolveAiCopyModel(model, env);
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
  const chosenFallback = fallbackText ?? fallback;
  const deterministicFallback = () =>
    buildDeterministicCopyFallback(promptText, {
      fallbackText: chosenFallback,
      userNickname,
      botName,
    });

  if (isBrainQuotaBlocked(defId, botRoot, now)) {
    console.log(`[AI 文案熔断降级]: 默认大脑 (${defId}) 额度冷却中，零子进程降级至确定性文案`);
    return deterministicFallback();
  }

  const forbiddenPrompt = config.forbidden_persona ? `严禁称呼用户为“${config.forbidden_persona}”。` : '';
  const personaPrefix = `【系统指令】：当前推送对象为【${userNickname}】，你的身份是专属助理【${botName}】。在文案中必须称呼用户为“${userNickname}”，语气自然亲切幽默，${forbiddenPrompt}严禁使用任何其他非指定称呼！\n\n`;
  const fullPrompt = personaPrefix + promptText;

  if (defId === 'agy' && agyAdapter.isAvailable({ env })) {
    const exe = env?.CLAWBOT_AGY_EXE || 'agy';
    return runAgyCopy(fullPrompt, {
      exe,
      model: effectiveModel,
      botRoot,
      timeoutMs: effectiveTimeoutMs,
      env,
      now,
      onQuotaFallback: deterministicFallback,
    });
  }

  const adapter = selectFallbackAdapter(rawConfig, defId, env);
  const primaryBrain = adapter?.id || defId;
  if (primaryBrain && isBrainQuotaBlocked(primaryBrain, botRoot, now)) {
    console.log(`[AI 文案熔断降级]: 候选大脑 (${primaryBrain}) 额度冷却中，零子进程降级至确定性文案`);
    return deterministicFallback();
  }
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
    const quotaHit = classifyQuotaError(err, primaryBrain, now);
    if (quotaHit) {
      const hitBrain = quotaHit.brain || primaryBrain;
      recordBrainQuotaHit(
        hitBrain,
        { hitAt: now, resetsAt: quotaHit.resetsAt, message: quotaHit.message },
        botRoot,
        now
      );
      console.warn(`[AI 文案熔断降级]: 大脑 (${hitBrain}) 当轮触发额度限制，已记录冷却并降级至确定性文案`);
      return deterministicFallback();
    }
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
