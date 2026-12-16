import { execFile, spawn } from 'node:child_process';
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

export const MAX_GEMINI_STDOUT_BYTES = 16 * 1024 * 1024;
export const MAX_GEMINI_STDERR_BYTES = 64 * 1024;

export const DEFAULT_GEMINI_CAPABILITIES = Object.freeze({
  hasOutputFormatJson: false,
  hasResume: false,
  hasApprovalModeYolo: true,
});

export const STANDARD_GEMINI_MODELS = Object.freeze([
  Object.freeze({
    id: 'gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
  }),
  Object.freeze({
    id: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
  }),
]);

export const GEMINI_AUTH_ERROR = /please login|not logged in|unauthenticated|authentication|oauth.*expired|invalid.*credential|\b401\b/i;
export const GEMINI_QUOTA_ERROR = /resource_exhausted|quota|rate.?limit|too many requests|\b429\b/i;
export const GEMINI_MODEL_ERROR = /invalid model|model.*not found|models\/.*is not found/i;
export const GEMINI_RESUME_ERROR = /session.*not found|conversation.*not found|invalid.*session|could not resume|failed to resume|no.*session.*found/i;

const ANSI_ESCAPE_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B\[[0-?]*[ -/]*[@-~]|\x1B[@-Z\\-_]/g;

const capabilityCache = new Map();
const inFlightProbes = new Map();

export const getGeminiExe = (env = process.env) => env?.CLAWBOT_GEMINI_EXE || 'gemini';

export function clearGeminiCapabilityCache() {
  capabilityCache.clear();
  inFlightProbes.clear();
}

export function stripAnsi(text) {
  return String(text ?? '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n');
}

export function trimBlankLines(text) {
  return String(text ?? '')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '')
    .trim();
}

export function resolveGeminiExecutablePath(exe, env = process.env) {
  if (!exe) return null;
  if (exe.includes('/') || exe.includes(path.sep)) {
    try {
      fs.accessSync(exe, fs.constants.X_OK);
      return path.resolve(exe);
    } catch {
      return null;
    }
  }
  const dirs = String(env?.PATH ?? process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exe);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return path.resolve(candidate);
    } catch {}
  }
  return null;
}

function resolveGeminiCacheKey(exe, env = process.env) {
  const resolved = resolveGeminiExecutablePath(exe, env);
  if (!resolved) return null;
  try {
    const st = fs.statSync(resolved);
    return `${resolved}::${st.mtimeMs}::${st.size}`;
  } catch {
    return resolved;
  }
}

export function parseGeminiHelpCapabilities(helpText) {
  const out = stripAnsi(helpText);
  const nonEmpty = out.trim().length > 0;
  return Object.freeze({
    hasOutputFormatJson: /--output-format\b/.test(out),
    hasResume: /--resume\b/.test(out),
    hasApprovalModeYolo: nonEmpty ? /\s-y[,\s]|--yolo\b/.test(out) : true,
  });
}

export function probeGeminiCapabilities({ exe, cwd = process.cwd(), env = process.env } = {}) {
  const targetExe = exe || getGeminiExe(env);
  const key = resolveGeminiCacheKey(targetExe, env);
  if (key && capabilityCache.has(key)) {
    return Promise.resolve(capabilityCache.get(key));
  }
  if (key && inFlightProbes.has(key)) {
    return inFlightProbes.get(key);
  }
  const promise = new Promise((resolve) => {
    const child = execFile(
      targetExe,
      ['--help'],
      {
        cwd,
        env,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const combined = `${stdout || ''}\n${stderr || ''}`;
        const hasOutput = combined.trim().length > 0;
        const caps = (!err || hasOutput)
          ? parseGeminiHelpCapabilities(combined)
          : DEFAULT_GEMINI_CAPABILITIES;
        if (key && (!err || hasOutput)) {
          capabilityCache.set(key, caps);
        }
        if (key) {
          inFlightProbes.delete(key);
        }
        resolve(caps);
      }
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
  if (key) {
    inFlightProbes.set(key, promise);
  }
  return promise;
}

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

export function geminiSettingsConfig(home = process.env.HOME) {
  const out = { model: '' };
  if (!home) return out;
  const filePath = path.join(home, '.gemini', 'settings.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return out;
  }
  const m = typeof parsed?.model === 'string'
    ? parsed.model.trim()
    : (typeof parsed?.model?.name === 'string' ? parsed.model.name.trim() : '');
  if (m) out.model = m;
  return out;
}

export function chosenGeminiModel(brain) {
  const id = typeof brain?.gemini_model === 'string' ? brain.gemini_model.trim() : '';
  return id ? { id, name: String(brain.gemini_model_name || id) } : null;
}

export async function listGeminiModels({ botRoot = process.cwd(), env = process.env } = {}) {
  const home = env?.HOME ?? process.env.HOME ?? botRoot;
  const cfg = geminiSettingsConfig(home);
  const models = STANDARD_GEMINI_MODELS.map((m) => ({
    id: m.id,
    name: m.name,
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
        custom: true,
      });
    }
  }
  return {
    ok: true,
    models,
    defaultModel: models[0] || null,
    configuredModel: cfg.model,
  };
}

export async function readGeminiQuota({ botRoot = process.cwd(), env = process.env } = {}) {
  const available = isExecutableOnPath(getGeminiExe(env), env);
  let state = {};
  try {
    state = readStateAt('gemini_quota', botRoot);
  } catch {}
  return {
    ok: available,
    available,
    hit_at: Number(state?.hit_at) || null,
    resets_at: Number(state?.resets_at) || null,
    detail: typeof state?.detail === 'string' ? state.detail : '',
    why: available ? '' : '未安装 gemini 命令',
  };
}

export function buildGeminiArgs({
  conversationId = null,
  modelId = null,
  capabilities = DEFAULT_GEMINI_CAPABILITIES,
} = {}) {
  const args = ['-y', '-p', ''];
  if (modelId) args.push('-m', modelId);
  if (capabilities?.hasOutputFormatJson) args.push('--output-format', 'json');
  if (capabilities?.hasResume && conversationId) args.push('--resume', conversationId);
  return args;
}

function extractGeminiStatsTokens(stats) {
  if (!stats || typeof stats !== 'object') return null;
  if (Number.isFinite(stats.input_tokens)) return stats.input_tokens;
  if (Number.isFinite(stats.tokens?.prompt)) return stats.tokens.prompt;
  if (stats.models && typeof stats.models === 'object') {
    let total = 0;
    let found = false;
    for (const m of Object.values(stats.models)) {
      const n = Number(m?.tokens?.prompt ?? m?.tokens?.input);
      if (Number.isFinite(n)) {
        total += n;
        found = true;
      }
    }
    if (found) return total;
  }
  return null;
}

export function extractGeminiOutput(rawStdout, capabilities = DEFAULT_GEMINI_CAPABILITIES) {
  const cleaned = trimBlankLines(stripAnsi(rawStdout));
  if (!cleaned) {
    return { reply: '', sessionId: null, contextTokens: null, structuredError: '' };
  }
  if (capabilities?.hasOutputFormatJson) {
    let parsed = null;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const braceIdx = cleaned.indexOf('{');
      if (braceIdx > 0 && cleaned.endsWith('}')) {
        try {
          parsed = JSON.parse(cleaned.slice(braceIdx));
        } catch {}
      }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rawErr = parsed.error;
      const structuredError = typeof rawErr === 'string'
        ? rawErr.trim()
        : (typeof rawErr?.message === 'string' ? rawErr.message.trim() : '');
      const body = parsed.response ?? parsed.result ?? '';
      const reply = typeof body === 'string' ? trimBlankLines(stripAnsi(body)) : '';
      const rawSid = typeof parsed.session_id === 'string'
        ? parsed.session_id.trim()
        : (typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '');
      return {
        reply,
        sessionId: rawSid || null,
        contextTokens: extractGeminiStatsTokens(parsed.stats),
        structuredError,
      };
    }
  }
  return {
    reply: cleaned,
    sessionId: null,
    contextTokens: null,
    structuredError: '',
  };
}

export function classifyGeminiFailure(text, { timedOut = false } = {}) {
  if (timedOut) return 'timeout';
  const s = String(text || '');
  if (GEMINI_MODEL_ERROR.test(s)) return 'model';
  if (GEMINI_AUTH_ERROR.test(s)) return 'auth';
  if (GEMINI_QUOTA_ERROR.test(s)) return 'quota';
  return 'error';
}

function parseGeminiQuotaResetMs(text, now = Date.now()) {
  const s = String(text || '');
  const rel = s.match(/resets?\s+in\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
  if (rel && (rel[1] || rel[2] || rel[3])) {
    const ms = ((Number(rel[1]) || 0) * 3600 + (Number(rel[2]) || 0) * 60 + (Number(rel[3]) || 0)) * 1000;
    if (ms > 0) return now + ms;
  }
  return null;
}

let activeGeminiRuns = 0;
export const geminiActiveCount = () => activeGeminiRuns;

function spawnGeminiOnce({
  promptText,
  conversationId,
  freshPrompt,
  tagsPath,
  botRoot,
  env,
  rawConfig,
  timeoutMs,
  isRetry,
  exe,
  caps,
  chosen,
  modelId,
  startedAt,
}) {
  const args = buildGeminiArgs({ conversationId, modelId, capabilities: caps });
  const childEnv = {
    ...env,
    CLAWBOT_REPLY_TAGS: tagsPath,
  };
  const effectiveTimeoutMs = Number(
    timeoutMs || env?.ROUTINE_AGENT_TIMEOUT_MS || process.env.ROUTINE_AGENT_TIMEOUT_MS
  ) || 60 * 60_000;

  return new Promise((resolve, reject) => {
    console.log(`[调用 gemini]: 会话ID=${caps.hasResume && conversationId ? conversationId : '(无状态会话)'}${modelId ? `，模型=${modelId}` : ''}`);

    let child;
    try {
      child = spawn(exe, args, {
        cwd: botRoot,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      const tags = takeReplyTags(tagsPath);
      const err = new Error(`Gemini spawn failed: ${spawnErr.message}`);
      err.agentFailure = 'error';
      err.tags = tags;
      if (chosen) err.chosenModel = chosen;
      return reject(err);
    }

    activeGeminiRuns++;
    let settled = false;
    let timedOut = false;
    let stdoutOverflow = false;
    let stdoutBytes = 0;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const stdoutChunks = [];
    let stderrTail = '';

    const killTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        } catch {}
      }, 2000).unref?.();
    }, effectiveTimeoutMs);

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_GEMINI_STDOUT_BYTES) {
        if (!stdoutOverflow) {
          stdoutOverflow = true;
          try {
            child.kill('SIGTERM');
          } catch {}
        }
        return;
      }
      stdoutChunks.push(stdoutDecoder.write(chunk));
    });

    child.stderr.on('data', (chunk) => {
      stderrTail += stderrDecoder.write(chunk);
      if (stderrTail.length > MAX_GEMINI_STDERR_BYTES) {
        stderrTail = stderrTail.slice(-MAX_GEMINI_STDERR_BYTES);
      }
    });

    const finalize = (spawnErr, code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      activeGeminiRuns = Math.max(0, activeGeminiRuns - 1);

      if (!stdoutOverflow) {
        const tailOut = stdoutDecoder.end();
        if (tailOut) stdoutChunks.push(tailOut);
      }
      stderrTail += stderrDecoder.end();
      if (stderrTail.length > MAX_GEMINI_STDERR_BYTES) {
        stderrTail = stderrTail.slice(-MAX_GEMINI_STDERR_BYTES);
      }

      const rawStdout = stdoutChunks.join('');
      const extracted = extractGeminiOutput(rawStdout, caps);
      const cleanStderr = trimBlankLines(stripAnsi(stderrTail));
      const tags = takeReplyTags(tagsPath);

      const failed = Boolean(
        spawnErr
        || timedOut
        || stdoutOverflow
        || extracted.structuredError
        || code !== 0
        || signal !== null
        || !extracted.reply
      );

      if (failed) {
        const combined = [
          extracted.structuredError,
          cleanStderr,
          code !== 0 || signal !== null ? trimBlankLines(stripAnsi(rawStdout)) : '',
          spawnErr?.message || '',
          stdoutOverflow ? 'gemini stdout exceeded 16MB limit' : '',
        ].filter(Boolean).join('\n');

        if (
          caps.hasResume
          && conversationId
          && !isRetry
          && !timedOut
          && !stdoutOverflow
          && freshPrompt
          && GEMINI_RESUME_ERROR.test(combined)
        ) {
          console.warn(`[gemini] 会话 ${conversationId} 恢复失败，改用无状态提示词重试`);
          return runGemini(freshPrompt, null, null, tagsPath, {
            botRoot,
            env,
            rawConfig,
            timeoutMs,
            isRetry: true,
          })
            .then((res) => resolve({
              ...res,
              reply: `${CONVERSATION_LOST_NOTICE}\n\n${res.reply}`,
              tags: [...new Set([...tags, ...(res.tags || [])])],
            }))
            .catch(reject);
        }

        const kind = classifyGeminiFailure(combined, { timedOut: timedOut || signal === 'SIGTERM' });
        const summary = (
          extracted.structuredError
          || cleanStderr.slice(-300)
          || trimBlankLines(stripAnsi(rawStdout)).slice(-300)
          || spawnErr?.message
          || `exit ${code ?? signal ?? '-'}`
        ).slice(0, 300);

        const resetsAt = kind === 'quota' ? parseGeminiQuotaResetMs(combined) : null;
        if (kind === 'quota') {
          try {
            writeStateAt('gemini_quota', {
              hit_at: Date.now(),
              resets_at: resetsAt,
              detail: summary.slice(0, 160),
            }, botRoot);
          } catch {}
        }

        console.error(`[gemini exec error]: kind=${kind} ${summary}`);
        const err = new Error(`Gemini processing failed (${kind}): ${summary}`);
        err.agentFailure = kind;
        err.brain = 'gemini';
        if (kind === 'quota') err.quota = { resetsAt };
        err.tags = tags;
        if (chosen || kind === 'model') {
          err.chosenModel = chosen || (modelId ? { id: modelId, name: modelId } : null);
        }
        return reject(err);
      }

      let finalReply = extracted.reply;
      try {
        finalReply = attachTurnMedia(finalReply, startedAt, [], botRoot);
      } catch (e) {
        console.warn(`[补发] 没能补发：${e.message}`);
      }

      const nextConvId = caps.hasResume
        ? (extracted.sessionId || conversationId || null)
        : null;

      resolve({
        reply: finalReply,
        conversationId: nextConvId,
        contextTokens: extracted.contextTokens,
        tags,
        brain: 'gemini',
      });
    };

    child.on('error', (err) => finalize(err, null, null));
    child.on('close', (code, signal) => finalize(null, code, signal));

    child.stdin.on('error', () => {});
    child.stdin.end(String(promptText ?? ''));
  });
}

export function runGemini(promptText, conversationId = null, freshPrompt = null, tagsFile = null, {
  botRoot = process.cwd(),
  env = process.env,
  rawConfig = null,
  timeoutMs = null,
  isRetry = false,
} = {}) {
  const tagsPath = tagsFile || newReplyTagsFile(botRoot);
  if (resolveDefaultBrain(rawConfig, botRoot) !== 'gemini') {
    try {
      fs.appendFileSync(tagsPath, 'Gemini\n');
    } catch {}
  }

  const startedAt = Date.now();
  const exe = getGeminiExe(env);
  let chosen = null;
  try {
    chosen = chosenGeminiModel(readStateAt('brain', botRoot));
  } catch {}
  const modelId = chosen?.id || null;

  const cacheKey = resolveGeminiCacheKey(exe, env);
  if (!cacheKey) {
    return spawnGeminiOnce({
      promptText,
      conversationId,
      freshPrompt,
      tagsPath,
      botRoot,
      env,
      rawConfig,
      timeoutMs,
      isRetry,
      exe,
      caps: DEFAULT_GEMINI_CAPABILITIES,
      chosen,
      modelId,
      startedAt,
    });
  }
  const cachedCaps = capabilityCache.get(cacheKey);
  if (cachedCaps) {
    return spawnGeminiOnce({
      promptText,
      conversationId,
      freshPrompt,
      tagsPath,
      botRoot,
      env,
      rawConfig,
      timeoutMs,
      isRetry,
      exe,
      caps: cachedCaps,
      chosen,
      modelId,
      startedAt,
    });
  }

  return probeGeminiCapabilities({ exe, cwd: botRoot, env }).then((caps) =>
    spawnGeminiOnce({
      promptText,
      conversationId,
      freshPrompt,
      tagsPath,
      botRoot,
      env,
      rawConfig,
      timeoutMs,
      isRetry,
      exe,
      caps,
      chosen,
      modelId,
      startedAt,
    })
  );
}

export const geminiAdapter = {
  id: 'gemini',
  label: 'Gemini',
  replyTag: 'Gemini',
  stateName: 'gemini',
  stateless: false,
  isAvailable: ({ env = process.env } = {}) => isExecutableOnPath(getGeminiExe(env), env),
  listModels: ({ botRoot = process.cwd(), env = process.env } = {}) => listGeminiModels({ botRoot, env }),
  readQuota: ({ botRoot = process.cwd(), env = process.env } = {}) => readGeminiQuota({ botRoot, env }),
  runTurn: ({
    promptText,
    conversationId = null,
    freshPrompt = null,
    tagsFile = null,
    botRoot = process.cwd(),
    env = process.env,
    rawConfig = null,
    timeoutMs = null,
  }) => runGemini(promptText, conversationId, freshPrompt, tagsFile, { botRoot, env, rawConfig, timeoutMs }),
};
