import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  CONVERSATION_LOST_NOTICE,
  attachTurnMedia,
  isExecutableOnPath,
  newReplyTagsFile,
  readStateAt,
  takeReplyTags,
  writeStateAt,
} from '../routine/delivery.js';

export const MAX_STREAM_LINE_BYTES = 16 * 1024 * 1024;
export const CLAUDE_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'max']);

export const STANDARD_CLAUDE_MODELS = Object.freeze([
  Object.freeze({
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    levels: CLAUDE_EFFORT_LEVELS,
    defaultLevel: 'high',
  }),
  Object.freeze({
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    levels: CLAUDE_EFFORT_LEVELS,
    defaultLevel: 'high',
  }),
  Object.freeze({
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    levels: CLAUDE_EFFORT_LEVELS,
    defaultLevel: 'medium',
  }),
]);

export const CLAUDE_RESUME_ERROR = /no conversation found|conversation.*not found|invalid.*session|session.*not found|could not resume/i;
export const CLAUDE_AUTH_ERROR = /not logged in|please run \/login|authentication_error|invalid x-api-key|invalid api key|oauth token.*expired|unauthorized|\b401\b/i;
export const CLAUDE_QUOTA_ERROR = /rate.?limit|usage.?limit|credit balance is too low|exceeded your|\b429\b|overloaded/i;
export const CLAUDE_MODEL_ERROR = /invalid model|model.*not found|model.*does not exist|not_found_error.*model/i;

export const getClaudeExe = (env = process.env) => env?.CLAWBOT_CLAUDE_EXE || 'claude';

function resolveDefaultBrainFromDisk(botRoot) {
  try {
    const sameCwd = path.resolve(botRoot) === path.resolve(process.cwd());
    const configPath = sameCwd && process.env.BOT_CONFIG_PATH
      ? process.env.BOT_CONFIG_PATH
      : path.join(botRoot, 'config.json');
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const raw = typeof parsed?.default_brain === 'string' ? parsed.default_brain.trim().toLowerCase() : '';
    return raw || 'agy';
  } catch {
    return 'agy';
  }
}

function resolveDefaultBrain(rawConfig, botRoot) {
  if (rawConfig && typeof rawConfig === 'object') {
    const raw = typeof rawConfig.default_brain === 'string' ? rawConfig.default_brain.trim().toLowerCase() : '';
    return raw || 'agy';
  }
  return resolveDefaultBrainFromDisk(botRoot);
}

export function claudeSettingsConfig(home = process.env.HOME) {
  const out = { model: '', effort: '' };
  if (!home) return out;
  const candidates = [
    path.join(home, '.claude', 'settings.local.json'),
    path.join(home, '.claude', 'settings.json'),
  ];
  for (const filePath of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!out.model) {
      const m = typeof parsed?.model === 'string'
        ? parsed.model.trim()
        : (typeof parsed?.env?.ANTHROPIC_MODEL === 'string' ? parsed.env.ANTHROPIC_MODEL.trim() : '');
      if (m) out.model = m;
    }
    if (!out.effort) {
      const rawEffort = typeof parsed?.effortLevel === 'string'
        ? parsed.effortLevel.trim().toLowerCase()
        : (typeof parsed?.effort === 'string' ? parsed.effort.trim().toLowerCase() : '');
      if (CLAUDE_EFFORT_LEVELS.includes(rawEffort)) out.effort = rawEffort;
    }
  }
  return out;
}

export function chosenClaudeModel(brain) {
  const id = typeof brain?.claude_model === 'string' ? brain.claude_model.trim() : '';
  return id ? { id, name: String(brain.claude_model_name || id) } : null;
}

export function chosenClaudeEffort(brain) {
  const e = typeof brain?.claude_effort === 'string' ? brain.claude_effort.trim().toLowerCase() : '';
  return CLAUDE_EFFORT_LEVELS.includes(e) ? e : null;
}

export async function listClaudeModels({ botRoot = process.cwd(), env = process.env } = {}) {
  const home = env?.HOME ?? process.env.HOME ?? botRoot;
  const cfg = claudeSettingsConfig(home);
  const models = STANDARD_CLAUDE_MODELS.map((m) => ({
    id: m.id,
    name: m.name,
    levels: [...m.levels],
    defaultLevel: m.defaultLevel,
  }));
  if (cfg.model) {
    const existingIdx = models.findIndex((m) => m.id === cfg.model);
    if (existingIdx > 0) {
      const [hit] = models.splice(existingIdx, 1);
      models.unshift(hit);
    } else if (existingIdx < 0) {
      models.unshift({
        id: cfg.model,
        name: cfg.model,
        levels: [...CLAUDE_EFFORT_LEVELS],
        defaultLevel: 'high',
        custom: true,
      });
    }
  }
  const defaultModel = models[0] || null;
  const defaultEffort = cfg.effort || defaultModel?.defaultLevel || 'high';
  return {
    ok: true,
    models,
    defaultModel,
    defaultEffort,
    configuredModel: cfg.model,
  };
}

export async function readClaudeQuota({ botRoot = process.cwd(), env = process.env } = {}) {
  const available = isExecutableOnPath(getClaudeExe(env), env);
  let state = {};
  try {
    state = readStateAt('claude_quota', botRoot);
  } catch {}
  return {
    ok: available,
    available,
    hit_at: Number(state?.hit_at) || null,
    resets_at: Number(state?.resets_at) || null,
    detail: typeof state?.detail === 'string' ? state.detail : '',
    why: available ? '' : '未安装 claude 命令',
  };
}

export function buildClaudeArgs({ conversationId = null, modelId = null, effort = null } = {}) {
  return [
    '-p',
    '--verbose',
    '--dangerously-skip-permissions',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    ...(conversationId ? ['--resume', conversationId] : []),
    ...(modelId ? ['--model', modelId] : []),
    ...(effort ? ['--effort', effort] : []),
  ];
}

export function claudeInputLine(promptText) {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: String(promptText ?? ''),
    },
  })}\n`;
}

export function classifyClaudeFailure(text, { timedOut = false } = {}) {
  if (timedOut) return 'timeout';
  const s = String(text || '');
  if (CLAUDE_MODEL_ERROR.test(s)) return 'model';
  if (CLAUDE_AUTH_ERROR.test(s)) return 'auth';
  if (CLAUDE_QUOTA_ERROR.test(s)) return 'quota';
  return 'error';
}

function parseClaudeQuotaResetMs(text, now = Date.now()) {
  const s = String(text || '');
  const rel = s.match(/resets?\s+in\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
  if (rel && (rel[1] || rel[2] || rel[3])) {
    const ms = ((Number(rel[1]) || 0) * 3600 + (Number(rel[2]) || 0) * 60 + (Number(rel[3]) || 0)) * 1000;
    if (ms > 0) return now + ms;
  }
  return null;
}

function consumeClaudeEventLine(rawLine, state) {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed[0] !== '{') return;
  let ev;
  try {
    ev = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!ev || typeof ev !== 'object') return;

  if (
    (ev.type === 'system' || ev.type === 'assistant' || ev.type === 'result')
    && typeof ev.session_id === 'string'
    && ev.session_id.trim()
  ) {
    state.sessionId = ev.session_id.trim();
  }

  const u = (ev.usage && typeof ev.usage === 'object')
    ? ev.usage
    : (ev.message?.usage && typeof ev.message.usage === 'object' ? ev.message.usage : null);
  if (u) {
    const hasTokenField = u.input_tokens !== undefined
      || u.cache_creation_input_tokens !== undefined
      || u.cache_read_input_tokens !== undefined;
    if (hasTokenField) {
      state.contextTokens = (Number(u.input_tokens) || 0)
        + (Number(u.cache_creation_input_tokens) || 0)
        + (Number(u.cache_read_input_tokens) || 0);
      state.lastUsage = u;
    }
  }

  if (ev.type === 'assistant') {
    if (typeof ev.error === 'string' && ev.error.trim()) {
      state.assistantError = ev.error.trim();
    }
    const content = ev.message?.content;
    if (Array.isArray(content)) {
      const parts = [];
      for (const item of content) {
        if (item && item.type === 'text' && typeof item.text === 'string' && item.text) {
          parts.push(item.text);
        }
      }
      const joined = parts.join('\n').trim();
      if (joined) state.assistantText = joined;
    }
    return;
  }

  if (ev.type === 'result') {
    state.sawResult = true;
    if (ev.is_error || ev.subtype === 'error' || ev.status === 'ERROR') {
      state.isError = true;
    }
    if (typeof ev.result === 'string') {
      state.resultText = ev.result;
    }
    if (state.isError) {
      const detail = (typeof ev.result === 'string' && ev.result.trim())
        || (typeof ev.error === 'string' && ev.error.trim())
        || (typeof ev.error?.message === 'string' && ev.error.message.trim())
        || (Array.isArray(ev.errors) && ev.errors.map((x) => (typeof x === 'string' ? x : x?.message || '')).filter(Boolean).join('; '))
        || '';
      if (detail) state.errorText = detail;
    }
    return;
  }

  if (ev.type === 'error') {
    state.isError = true;
    const detail = (typeof ev.error === 'string' && ev.error.trim())
      || (typeof ev.error?.message === 'string' && ev.error.message.trim())
      || (typeof ev.message === 'string' && ev.message.trim())
      || '';
    if (detail) state.errorText = detail;
  }
}

let activeClaudeRuns = 0;
export const claudeActiveCount = () => activeClaudeRuns;

export function runClaude(promptText, conversationId = null, freshPrompt = null, tagsFile = null, {
  botRoot = process.cwd(),
  env = process.env,
  rawConfig = null,
  isRetry = false,
} = {}) {
  const tagsPath = tagsFile || newReplyTagsFile(botRoot);
  if (resolveDefaultBrain(rawConfig, botRoot) !== 'claude') {
    try {
      fs.appendFileSync(tagsPath, 'Claude\n');
    } catch {}
  }

  const startedAt = Date.now();
  const exe = getClaudeExe(env);
  const timeoutMs = Number(env?.ROUTINE_AGENT_TIMEOUT_MS || process.env.ROUTINE_AGENT_TIMEOUT_MS) || 60 * 60_000;

  let chosen = null;
  let effort = null;
  try {
    const brainState = readStateAt('brain', botRoot);
    chosen = chosenClaudeModel(brainState);
    effort = chosenClaudeEffort(brainState);
  } catch {}

  const modelId = chosen?.id || null;
  const args = buildClaudeArgs({ conversationId, modelId, effort });
  const childEnv = {
    ...env,
    IS_SANDBOX: env?.IS_SANDBOX || '1',
    CLAWBOT_REPLY_TAGS: tagsPath,
  };

  return new Promise((resolve, reject) => {
    console.log(`[调用 claude]: 会话ID=${conversationId || '(全新会话)'}${modelId ? `，模型=${modelId}` : ''}${effort ? `，推理=${effort}` : ''}`);

    let child;
    try {
      child = spawn(exe, args, {
        cwd: botRoot,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      const tags = takeReplyTags(tagsPath);
      const err = new Error(`Claude spawn failed: ${spawnErr.message}`);
      err.agentFailure = 'error';
      err.tags = tags;
      if (chosen) err.chosenModel = chosen;
      return reject(err);
    }

    activeClaudeRuns++;
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let lineBuf = '';
    let maxBufferBytesSeen = 0;
    let stderrTail = '';

    const streamState = {
      sessionId: conversationId,
      resultText: '',
      assistantText: '',
      assistantError: '',
      errorText: '',
      isError: false,
      sawResult: false,
      lineOverflow: false,
      contextTokens: null,
      lastUsage: null,
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 2000);
      killTimer.unref?.();
    }, timeoutMs);

    const drainLines = (flush = false) => {
      let start = 0;
      let nl;
      while ((nl = lineBuf.indexOf('\n', start)) >= 0) {
        const line = lineBuf.slice(start, nl);
        start = nl + 1;
        if (line.length > 1) consumeClaudeEventLine(line, streamState);
      }
      if (start > 0) {
        lineBuf = lineBuf.slice(start);
      }
      if (flush && lineBuf.trim()) {
        consumeClaudeEventLine(lineBuf, streamState);
        lineBuf = '';
      }
      if (lineBuf.length > maxBufferBytesSeen) {
        maxBufferBytesSeen = lineBuf.length;
      }
      if (lineBuf.length > 4 * 1024 * 1024 && Buffer.byteLength(lineBuf, 'utf8') >= MAX_STREAM_LINE_BYTES) {
        streamState.lineOverflow = true;
        lineBuf = '';
        try {
          child.kill('SIGTERM');
        } catch {}
      }
    };

    child.stdout.on('data', (chunk) => {
      if (streamState.lineOverflow) return;
      lineBuf += stdoutDecoder.write(chunk);
      drainLines(false);
    });

    child.stderr.on('data', (chunk) => {
      stderrTail += stderrDecoder.write(chunk);
      if (stderrTail.length > 4096) {
        stderrTail = stderrTail.slice(-4096);
      }
    });

    const finalize = (spawnErr, code, signal) => {
      if (settled) return;
      settled = true;
      activeClaudeRuns--;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);

      if (!streamState.lineOverflow) {
        lineBuf += stdoutDecoder.end();
        drainLines(true);
      }
      stderrTail += stderrDecoder.end();
      if (stderrTail.length > 4096) stderrTail = stderrTail.slice(-4096);

      const tags = takeReplyTags(tagsPath);
      const reply = (streamState.resultText.trim() || streamState.assistantText.trim());
      const failed = Boolean(
        spawnErr
        || timedOut
        || streamState.lineOverflow
        || streamState.isError
        || code !== 0
        || signal !== null
        || !reply
      );

      if (failed) {
        const combined = [
          streamState.errorText,
          streamState.assistantError,
          streamState.isError ? streamState.resultText : '',
          stderrTail.trim(),
          spawnErr?.message || '',
          streamState.lineOverflow ? 'stream-json single line exceeded 16MB limit' : '',
        ].filter(Boolean).join('\n');

        if (
          conversationId
          && !isRetry
          && !timedOut
          && !streamState.lineOverflow
          && CLAUDE_RESUME_ERROR.test(combined)
        ) {
          console.warn(`[claude] 会话 ${conversationId} 恢复失败，开新会话重试`);
          return runClaude(freshPrompt || promptText, null, null, tagsPath, {
            botRoot,
            env,
            rawConfig,
            isRetry: true,
          })
            .then((res) => resolve({
              ...res,
              reply: `${CONVERSATION_LOST_NOTICE}\n\n${res.reply}`,
              tags: [...new Set([...tags, ...(res.tags || [])])],
            }))
            .catch(reject);
        }

        const kind = classifyClaudeFailure(combined, { timedOut: Boolean(timedOut && !streamState.lineOverflow) });
        const summary = (
          streamState.errorText
          || streamState.assistantError
          || stderrTail.trim().slice(-300)
          || spawnErr?.message
          || `exit ${code ?? signal ?? '-'}`
        ).slice(0, 300);

        const resetsAt = kind === 'quota' ? parseClaudeQuotaResetMs(combined) : null;
        if (kind === 'quota') {
          try {
            writeStateAt('claude_quota', {
              hit_at: Date.now(),
              resets_at: resetsAt,
              detail: summary.slice(0, 160),
            }, botRoot);
          } catch {}
        }

        console.error(`[claude exec error]: kind=${kind} ${summary}`);
        const err = new Error(`Claude processing failed (${kind}): ${summary}`);
        err.agentFailure = kind;
        err.brain = 'claude';
        if (kind === 'quota') err.quota = { resetsAt };
        err.tags = tags;
        if (chosen || kind === 'model') {
          err.chosenModel = chosen || (modelId ? { id: modelId, name: modelId } : null);
        }
        return reject(err);
      }

      let finalReply = reply;
      try {
        finalReply = attachTurnMedia(finalReply, startedAt, [], botRoot);
      } catch (e) {
        console.warn(`[补发] 没能补发：${e.message}`);
      }

      if (streamState.lastUsage) {
        console.log(`[claude 用量]: 上下文约 ${streamState.contextTokens ?? '?'} tokens，输出 ${streamState.lastUsage.output_tokens ?? '?'} tokens`);
      }

      resolve({
        reply: finalReply,
        conversationId: streamState.sessionId || conversationId,
        contextTokens: streamState.contextTokens,
        tags,
        brain: 'claude',
        maxBufferChars: maxBufferBytesSeen,
      });
    };

    child.on('error', (err) => finalize(err, null, null));
    child.on('close', (code, signal) => finalize(null, code, signal));

    child.stdin.on('error', () => {});
    child.stdin.end(claudeInputLine(promptText));
  });
}

export const claudeAdapter = {
  id: 'claude',
  label: 'Claude',
  replyTag: 'Claude',
  stateName: 'claude',
  isAvailable: ({ env = process.env } = {}) => isExecutableOnPath(getClaudeExe(env), env),
  listModels: ({ botRoot = process.cwd(), env = process.env } = {}) => listClaudeModels({ botRoot, env }),
  readQuota: ({ botRoot = process.cwd(), env = process.env } = {}) => readClaudeQuota({ botRoot, env }),
  runTurn: ({
    promptText,
    conversationId = null,
    freshPrompt = null,
    tagsFile = null,
    botRoot = process.cwd(),
    env = process.env,
    rawConfig = null,
  }) => runClaude(promptText, conversationId, freshPrompt, tagsFile, { botRoot, env, rawConfig }),
};
