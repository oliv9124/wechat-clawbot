import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { AGY_STREAM_ARGS, agyInputLine, agyOutcome, agyContextTokens, recordAgentResult } from '../agent_health.js';
import { listAgyModels, chosenModel, isModelSelectionError } from '../brain_menu.js';
import { readAgyUsage, parseAgyQuotaError } from '../quota.js';
import {
  bjWhen,
  readStateAt,
  writeStateAt,
  isExecutableOnPath,
  newReplyTagsFile,
  takeReplyTags,
  agyTurnImages,
  attachTurnMedia,
} from '../routine/delivery.js';

export {
  agyOutcome,
  agyContextTokens,
  recordAgentResult,
  parseAgyQuotaError,
  isModelSelectionError,
  agyTurnImages,
};

let activeAgyRuns = 0;
export const agyActiveCount = () => activeAgyRuns;

export function runAgent(promptText, conversationId = null, freshPrompt = null, tagsFile = null, {
  botRoot = process.cwd(),
  env = process.env,
  rawConfig = null,
} = {}) {
  const tagsPath = tagsFile || newReplyTagsFile(botRoot);
  const defBrain = typeof rawConfig?.default_brain === 'string' ? rawConfig.default_brain.trim().toLowerCase() : 'agy';
  if (defBrain && defBrain !== 'agy') {
    try { fs.appendFileSync(tagsPath, 'Antigravity\n'); } catch {}
  }
  const startedAt = Date.now();
  const timeoutMs = Number(env?.ROUTINE_AGENT_TIMEOUT_MS || process.env.ROUTINE_AGENT_TIMEOUT_MS) || 60 * 60_000;
  const exe = env?.CLAWBOT_AGY_EXE || process.env.CLAWBOT_AGY_EXE || 'agy';
  let model = null;
  try { model = chosenModel(readStateAt('brain', botRoot)); } catch {}
  return new Promise((resolve, reject) => {
    const args = ['--dangerously-skip-permissions'];
    if (model) args.push('--model', model.id);
    if (conversationId) {
      args.push('--conversation', conversationId);
    }
    args.push(...AGY_STREAM_ARGS);

    console.log(`[调用 agy]: 会话ID=${conversationId || '(全新会话)'}${model ? `，模型=${model.id}` : ''}`);

    activeAgyRuns++;
    const child = execFile(
      exe,
      args,
      {
        cwd: botRoot,
        timeout: timeoutMs,
        env: { ...env, CLAWBOT_REPLY_TAGS: tagsPath },
        maxBuffer: 20 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        activeAgyRuns--;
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
            recordAgentResult('routine', outcome, botRoot);
            try { writeStateAt('agy_quota', { hit_at: Date.now(), resets_at: quotaHit.resetsAt }, botRoot); } catch {}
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
            return runAgent(freshPrompt || promptText, null, null, tagsPath, { botRoot, env, rawConfig })
              .then((res) => resolve({ ...res, resumeFailed: true, tags: [...new Set([...tags, ...(res.tags || [])])] }))
              .catch(reject);
          }
          recordAgentResult('routine', outcome, botRoot);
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

        recordAgentResult('routine', outcome, botRoot);
        if (outcome.warning) console.warn(`[agy 提示] 有回复，但带着提示（照常使用回复）：${outcome.warning}`);
        const usage = outcome.json.usage;
        if (usage) console.log(`[agy 用量]: 输入 ${usage.input_tokens ?? '?'} tokens，输出 ${usage.output_tokens ?? '?'} tokens`);
        const agyConv = outcome.json.conversation_id || conversationId;
        let agyReply = outcome.json.response || '';
        try {
          agyReply = attachTurnMedia(agyReply, startedAt, agyTurnImages(agyConv, startedAt, botRoot), botRoot);
        } catch (e) {
          console.warn(`[补发] 没能补发：${e.message}`);
        }
        resolve({ reply: agyReply, conversationId: agyConv, contextTokens: agyContextTokens(stdout), tags, brain: 'agy' });
      }
    );
    child.stdin.on('error', () => {});
    child.stdin.end(agyInputLine(promptText));
  });
}

export const agyAdapter = {
  id: 'agy',
  label: 'Antigravity',
  replyTag: null,
  stateName: 'routine',
  isAvailable: ({ env = process.env } = {}) => isExecutableOnPath(env?.CLAWBOT_AGY_EXE || 'agy', env),
  listModels: ({ botRoot = process.cwd(), env = process.env } = {}) =>
    listAgyModels({ cwd: botRoot, env, exe: env?.CLAWBOT_AGY_EXE || 'agy' }),
  readQuota: ({ botRoot = process.cwd(), env = process.env } = {}) =>
    readAgyUsage({ cwd: botRoot, env, exe: env?.CLAWBOT_AGY_EXE || 'agy' }),
  runTurn: ({
    promptText,
    conversationId = null,
    freshPrompt = null,
    tagsFile = null,
    botRoot = process.cwd(),
    env = process.env,
    rawConfig = null,
  }) => runAgent(promptText, conversationId, freshPrompt, tagsFile, { botRoot, env, rawConfig }),
};
